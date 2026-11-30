import type { Page } from "@playwright/test";

export function highlightsDialog(page: Page) {
  const dialog = page.getByRole("dialog", { name: /highlights/i });
  return {
    dialog,
    momentCheckboxes: dialog.getByRole("checkbox", { name: /include moment/i }),
    close: dialog.getByRole("button", { name: /^close$/i }),
  };
}
