import { MainContent } from "@/components/shell/main-content";
import { RecentRow } from "@/components/start/recent-row";
import { StartComposer } from "@/components/start/start-composer";

export default function Home() {
  return (
    // `isolate` keeps the composer's backdrop glow behind this page's content only.
    <div className="relative isolate flex w-full flex-1 flex-col">
      <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 sm:px-8">
        <MainContent className="flex flex-1 flex-col items-center gap-14 pt-[9vh] pb-16 sm:gap-20 sm:pt-[14vh]">
          <StartComposer />
          <RecentRow />
        </MainContent>
      </div>
    </div>
  );
}
