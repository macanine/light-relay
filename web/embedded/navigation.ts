import { useSyncExternalStore } from "react";
import { sections } from "../lib/types";

const navigation = new EventTarget();

export function findSection(pathname: string) {
  const slug = pathname.slice(1).replace(/\/$/, "") || "dashboard";
  return sections.find((section) => section.slug === slug);
}

function subscribe(onChange: () => void) {
  navigation.addEventListener("change", onChange);
  window.addEventListener("popstate", onChange);
  return () => {
    navigation.removeEventListener("change", onChange);
    window.removeEventListener("popstate", onChange);
  };
}

function getSnapshot() {
  return window.location.href;
}

export function useLocation() {
  return new URL(useSyncExternalStore(subscribe, getSnapshot));
}

function navigate(href: string, replace: boolean) {
  const url = new URL(href, window.location.href);
  if (url.origin !== window.location.origin || url.href === window.location.href) return;

  const changedPage = url.pathname !== window.location.pathname;
  if (replace) window.history.replaceState(null, "", url);
  else window.history.pushState(null, "", url);
  navigation.dispatchEvent(new Event("change"));
  if (changedPage) window.scrollTo(0, 0);
}

const router = {
  push: (href: string) => navigate(href, false),
  replace: (href: string) => navigate(href, true),
};

export function useRouter() {
  return router;
}
