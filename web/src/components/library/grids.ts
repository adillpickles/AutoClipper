// The library's grid classes, in a plain module so the server-rendered skeleton and the client
// views share them.

/** Big tiles across the page's whole width: one on a phone, three on a laptop, more beyond. */
export const GALLERY_GRID =
  "grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-x-5 gap-y-8";

/** A channel's row of tiles that scrolls sideways, about three and a bit across on a laptop. */
export const CHANNEL_ROW =
  "grid snap-x grid-flow-col auto-cols-[82%] -mx-1 scroll-px-1 gap-4 overflow-x-auto px-1 pt-1 pb-3 [scrollbar-width:none] sm:auto-cols-[calc((100%-1rem)/2.15)] lg:auto-cols-[calc((100%-2rem)/3.15)] 2xl:auto-cols-[calc((100%-3rem)/4.15)] [&::-webkit-scrollbar]:hidden";
