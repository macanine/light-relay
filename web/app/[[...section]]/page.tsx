import { notFound } from "next/navigation";
import { Console } from "../../components/console";
import { sections } from "../../lib/types";

type PageProps = { params: Promise<{ section?: string[] }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ params }: PageProps) {
  const { section = [] } = await params;
  return { title: sections.find((item) => item.slug === (section[0] ?? "dashboard"))?.label };
}

export default async function Page({ params, searchParams }: PageProps) {
  const { section = [] } = await params;
  const selected = sections.find((item) => item.slug === (section[0] ?? "dashboard"));
  if (section.length > 1 || !selected) notFound();
  const search = await searchParams;
  const requestId = typeof search.request_id === "string" ? search.request_id.trim() : undefined;
  const modelSeed = typeof search.channel === "string" && typeof search.upstream === "string"
    ? { channel: search.channel, upstream: search.upstream }
    : undefined;
  const create = search.new === "1";
  return <Console section={selected.slug} requestId={requestId || undefined} modelSeed={modelSeed} create={create} />;
}
