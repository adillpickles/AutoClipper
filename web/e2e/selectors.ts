// Every selector the e2e specs use, one module per page under `selectors/`, so a redesign of one
// page only needs edits in that page's module. They go by role and accessible name (what a screen
// reader announces), not CSS classes or layout. Names are case-insensitive patterns so small copy
// changes still match. Specs import from here.

export { channelsPage } from "./selectors/channels";
export { editorPage } from "./selectors/editor";
export { highlightsDialog } from "./selectors/highlights";
export { libraryPage } from "./selectors/library";
export { readMomentCount, resultsPage } from "./selectors/results";
export { samplePage } from "./selectors/sample";
export { settingsPage } from "./selectors/settings";
export { setupPage } from "./selectors/setup";
export { appNav, shell } from "./selectors/shell";
export { startPage } from "./selectors/start";
export {
  EDITOR_URL,
  LIBRARY_HIGHLIGHT_URL,
  RESULTS_URL,
  SETUP_URL,
} from "./selectors/urls";
