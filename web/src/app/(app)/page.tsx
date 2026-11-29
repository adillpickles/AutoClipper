import { RecentRow } from "@/components/start/recent-row";
import { StartComposer } from "@/components/start/start-composer";

export default function Home() {
  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="flex flex-1 flex-col items-center gap-12 px-4 pt-8 pb-12 focus:outline-none sm:gap-14 sm:px-8 sm:pt-[16vh]"
    >
      <h1 className="sr-only">Analyze a VOD</h1>
      <StartComposer />
      <RecentRow />
    </main>
  );
}
