import { MainContent } from "@/components/shell/main-content";
import { RecentRow } from "@/components/start/recent-row";
import { StartComposer } from "@/components/start/start-composer";

export default function Home() {
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 sm:px-8">
      <MainContent className="flex flex-1 flex-col items-center gap-12 pt-8 pb-12 sm:gap-14 sm:pt-[16vh]">
        <h1 className="sr-only">Analyze a VOD</h1>
        <StartComposer />
        <RecentRow />
      </MainContent>
    </div>
  );
}
