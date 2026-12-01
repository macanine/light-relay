import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Light Relay", template: "%s · Light Relay" },
  description: "Light Relay 网关管理面板",
};

export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN" data-theme="light" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html:
              'try{if(localStorage.getItem("light-relay-theme")==="dark")document.documentElement.dataset.theme="dark"}catch{}',
          }}
        />
      </head>
      <body>{children}</body>
    </html>
  );
}
