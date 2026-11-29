import { AppShell } from "@/components/shell/app-shell";

/** Regular pages: the sidebar, the top bar and the page. */
export default function AppLayout({ children }: LayoutProps<"/">) {
  return <AppShell>{children}</AppShell>;
}
