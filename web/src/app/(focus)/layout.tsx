import { FocusShell } from "@/components/shell/focus-shell";

/** Focus pages (the setup page, the clip editor): no sidebar; each page draws a FocusTopBar. */
export default function FocusLayout({ children }: LayoutProps<"/">) {
  return <FocusShell>{children}</FocusShell>;
}
