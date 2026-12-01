import type { ComponentProps } from "react";
import { findSection, useRouter } from "./navigation";

type LinkProps = ComponentProps<"a"> & { href: string };

export default function Link({ href, onClick, target, ...props }: LinkProps) {
  const router = useRouter();
  return <a {...props} href={href} target={target} onClick={(event) => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
      event.altKey || event.shiftKey || (target && target !== "_self") ||
      event.currentTarget.hasAttribute("download")) return;

    const url = new URL(event.currentTarget.href);
    if (url.origin !== window.location.origin || url.hash || !findSection(url.pathname)) return;

    event.preventDefault();
    router.push(url.href);
  }} />;
}
