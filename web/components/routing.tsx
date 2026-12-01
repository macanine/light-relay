"use client";

import { Activity, ArrowRight, ChevronLeft, ChevronRight, GitBranch, History, Pause, Play, Radio, Server, Waypoints } from "lucide-react";
import { useRouter } from "next/navigation";
import { Fragment, useEffect, useState } from "react";
import { errorMessage, useApi, useResource } from "../lib/api";
import { useRoutingStream } from "../lib/routing-stream";
import { formatDate, label, query } from "../lib/types";
import type { Channel, RouteEvent } from "../lib/types";
import { Badge, Button, Details, Empty, ErrorBox, Field, Loading, Panel, PanelLink, Toggle } from "./ui";

const graph = [
  { name: "请求", icon: Radio, stages: ["received", "model_mapped"] },
  { name: "路由策略", icon: GitBranch, stages: ["session_identified", "candidates_filtered", "prefix_matched", "migration"] },
  { name: "上游", icon: Server, stages: ["channel_selected", "upstream_sent", "upstream_response", "first_token", "failover", "health"] },
  { name: "结果", icon: Activity, stages: ["finished"] },
];
const descriptions: Record<string, string> = {
  received: "已收到请求",
  model_mapped: "已完成模型映射",
  session_identified: "已识别会话",
  prefix_matched: "已评估前缀",
  candidates_filtered: "已筛选候选渠道",
  channel_selected: "已选择渠道",
  upstream_sent: "已发送至上游",
  upstream_response: "上游已响应",
  first_token: "已收到首个模型数据片段",
  failover: "故障转移",
  migration: "已迁移会话",
  finished: "请求已结束",
  health: "渠道健康状态已更新",
};
const streamLabels = { connecting: "连接中", live: "实时", reconnecting: "重新连接中", paused: "已暂停" };

function eventStatus(event?: RouteEvent) {
  const detail = event?.detail as { outcome?: string } | undefined;
  if (event?.stage === "finished") {
    switch (detail?.outcome) {
      case "failed": return { text: "请求失败", tone: "bad" } as const;
      case "cancelled": return { text: "请求已取消", tone: "warn" } as const;
      case "incomplete": return { text: "请求未完成", tone: "warn" } as const;
      case "success": return { text: "请求成功", tone: "good" } as const;
    }
  }
  if (event?.stage === "failover") return { text: descriptions.failover, tone: "warn" } as const;
  return { text: event ? descriptions[event.stage] ?? label(event.stage) : "", tone: "neutral" } as const;
}

function RouteGraph({ event, names, reduced }: { event?: RouteEvent; names: Map<string, string>; reduced: boolean }) {
  const active = graph.findIndex((node) => node.stages.includes(event?.stage ?? ""));
  const channel = event?.channel_id ? names.get(event.channel_id) ?? event.channel_id : null;
  const status = eventStatus(event);
  return <div className="route-map" data-reduced={reduced} data-tone={status.tone}>
    <ol aria-label="路由阶段" className="route-graph">
      {graph.map(({ name, icon: Icon }, index) => <Fragment key={name}>
        {index > 0 && <li className={`route-edge ${active === index ? "route-edge-active" : ""}`} aria-hidden="true"><span key={active === index ? event?.seq : undefined} /><ArrowRight /></li>}
        <li className={`route-node ${active === index ? "route-node-active" : ""}`} aria-current={active === index ? "step" : undefined}>
          <div className="route-node-icon"><Icon /></div><div><strong>{name}</strong>{active === index && event && <small>{status.text}</small>}</div>
        </li>
      </Fragment>)}
    </ol>
    {event && <div className="route-caption" aria-live="polite" aria-atomic="true">
      {channel && <Badge tone={status.tone}>{channel}</Badge>}<code title={event.request_id}>{event.request_id}</code>
    </div>}
  </div>;
}

function EventList({ events, activeSeq, names, replay, select }: { events: RouteEvent[]; activeSeq?: number; names: Map<string, string>; replay?: (id: string) => void; select?: (index: number) => void }) {
  return <ol className="event-list">
    {events.map((event, index) => {
      const status = eventStatus(event);
      return <li key={event.seq} data-tone={status.tone} className={event.seq === activeSeq ? "event-active" : ""} aria-current={select && event.seq === activeSeq ? "step" : undefined}>
      <span className="event-marker" />
      <div className="event-info">
        <div className="event-title">
          {select ? <button type="button" className="event-stage" onClick={() => select(index)}>{status.text}</button> : <strong>{status.text}</strong>}
          {event.channel_id && <Badge>{names.get(event.channel_id) ?? event.channel_id}</Badge>}
        </div>
        <div className="event-meta"><time dateTime={new Date(event.at * 1000).toISOString()}>{formatDate(event.at)}</time><span>#{event.seq}</span>{replay && <code title={event.request_id}>{event.request_id}</code>}</div>
        {event.detail !== undefined && event.detail !== null && <Details value={event.detail} title="事件详情" />}
      </div>
      {replay && <Button className="event-replay" variant="ghost" aria-label={`回放请求 ${event.request_id}`} onClick={() => replay(event.request_id)}><History />回放</Button>}
      </li>;
    })}
  </ol>;
}

function Replay({ id, names, reduced }: { id: string; names: Map<string, string>; reduced: boolean }) {
  const api = useApi();
  const [events, setEvents] = useState<RouteEvent[]>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const rows: RouteEvent[] = [];
      let after = 0;
      try {
        while (!controller.signal.aborted) {
          const page = await api<RouteEvent[]>(query("/routing/history", { request_id: id, after, limit: 1000 }), { signal: controller.signal });
          if (!page.length) break;
          page.sort((left, right) => left.seq - right.seq);
          const newest = page[page.length - 1].seq;
          if (newest <= after) throw new Error("路由历史记录没有返回更新的事件");
          rows.push(...page.filter((event) => event.seq > after));
          after = newest;
          if (page.length < 1000) break;
        }
        if (!controller.signal.aborted) setEvents(rows);
      } catch (error) {
        if (!controller.signal.aborted) setError(errorMessage(error));
      }
    }
    void load();
    return () => controller.abort();
  }, [api, id, retry]);

  const event = events?.[index];
  const next = events?.[index + 1];
  useEffect(() => {
    if (!playing || !event || !next) return;
    const delay = Math.max(550, Math.min(3000, (next.at - event.at) * 1000));
    const timer = setTimeout(() => setIndex(index + 1), delay);
    return () => clearTimeout(timer);
  }, [event, index, next, playing]);

  function jump(step: number) { setPlaying(false); setIndex(step); }
  return <>
    <Panel title="请求回放" detail={id} action={<PanelLink href={query("/logs", { request_id: id })}>请求日志</PanelLink>}>
      <ErrorBox>{error}</ErrorBox>
      {error && <div className="panel-body"><Button onClick={() => { setError(""); setRetry((attempt) => attempt + 1); }}>重新加载历史记录</Button></div>}
      {!events && !error && <Loading title="正在加载已记录的事件…" />}
      {events?.length === 0 && <Empty title="此请求暂无事件" action={<Button onClick={() => { setEvents(undefined); setRetry((attempt) => attempt + 1); }}>重试</Button>} />}
      {events && events.length > 0 && <><RouteGraph event={event} names={names} reduced={reduced} />
        <div className="playback">
          <Button className="icon-button" aria-label="上一条事件" disabled={index === 0} onClick={() => jump(index - 1)}><ChevronLeft /></Button>
          <Button disabled={events.length < 2} onClick={() => {
            if (playing && next) { setPlaying(false); return; }
            if (!next) setIndex(0);
            setPlaying(true);
          }}>{playing && next ? <><Pause />暂停</> : <><Play />{index === events.length - 1 ? "重新播放" : "播放"}</>}</Button>
          <Button className="icon-button" aria-label="下一条事件" disabled={!next} onClick={() => jump(index + 1)}><ChevronRight /></Button>
          <input type="range" aria-label="回放进度" aria-valuetext={`第 ${index + 1} 条事件，共 ${events.length} 条`} min={0} max={events.length - 1} value={index} onChange={(input) => jump(Number(input.target.value))} />
          <span className="mono muted">{index + 1} / {events.length}</span>
        </div>
      </>}
    </Panel>
    {events && events.length > 0 && <Panel title="事件记录"><EventList events={events} activeSeq={event?.seq} names={names} select={jump} /></Panel>}
  </>;
}

export function Routing({ requestId, onSessionExpired }: { requestId?: string; onSessionExpired: () => void }) {
  const router = useRouter();
  const [id, setId] = useState(requestId ?? "");
  const [paused, setPaused] = useState(false);
  const [reduced, setReduced] = useState(false);
  const channels = useResource<Channel[]>("/channels");
  const names = new Map((channels.data ?? []).map((channel) => [channel.id, channel.name]));
  const { events, connection } = useRoutingStream(!requestId && !paused, onSessionExpired);
  const current = events[events.length - 1];

  function replay(value: string) {
    setId(value);
    router.push(query("/routing", { request_id: value }));
  }
  return <div className="stack">
    <div className="page-toolbar routing-toolbar">
      <form className="inline-filter" onSubmit={(event) => { event.preventDefault(); if (id.trim()) replay(id.trim()); }}>
        <Field label="请求 ID"><input aria-label="要回放的请求 ID" placeholder="输入请求 ID…" value={id} onChange={(event) => setId(event.target.value)} required /></Field>
        <Button type="submit" disabled={!id.trim()}><History />加载回放</Button>
      </form>
      <div className="toolbar-actions">
        <Toggle label="减少动态效果" checked={reduced} onChange={setReduced} />
        {requestId ? <Button variant="primary" onClick={() => { setId(""); router.push("/routing"); }}><Radio />返回实时视图</Button> : <Button onClick={() => setPaused(!paused)}>{paused ? <><Play />恢复实时更新</> : <><Pause />暂停实时更新</>}</Button>}
      </div>
    </div>
    <ErrorBox>{channels.error}</ErrorBox>
    {requestId ? <Replay key={requestId} id={requestId} names={names} reduced={reduced} /> : <>
      <Panel title="路由路径" action={connection === "reconnecting" && <Badge tone="warn">{streamLabels.reconnecting}</Badge>}>
        <RouteGraph event={current} names={names} reduced={reduced} />
      </Panel>
      <Panel title="实时事件" action={<Waypoints className="panel-symbol" aria-hidden="true" />}>
        {events.length ? <EventList events={[...events].reverse()} activeSeq={current?.seq} names={names} replay={replay} /> : <Empty title={paused ? "事件流已暂停" : "尚未收到路由事件"} />}
      </Panel>
    </>}
  </div>;
}
