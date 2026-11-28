import type { Metadata } from "next";
import { Suspense } from "react";

import { ClipEditor } from "@/components/clip-editor";
import { FocusTopBar } from "@/components/shell/focus-shell";
import { ClipEditorSkeleton } from "@/components/ui/skeleton";

export const metadata: Metadata = {
  title: "Edit clip",
};

/** The back arrow needs the job ID, which is only known at request time. */
async function EditorTopBar({
  params,
}: {
  params: PageProps<"/jobs/[jobId]/results/[candidateId]">["params"];
}) {
  const { jobId } = await params;
  return (
    <FocusTopBar
      back={{
        href: `/jobs/${encodeURIComponent(jobId)}/results`,
        label: "Back to results",
      }}
      title="Edit clip"
    />
  );
}

export default function ClipEditorPage({
  params,
}: PageProps<"/jobs/[jobId]/results/[candidateId]">) {
  return (
    <>
      <Suspense fallback={<div className="h-12 shrink-0" />}>
        <EditorTopBar params={params} />
      </Suspense>
      <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 sm:px-8">
        <main
          id="main-content"
          tabIndex={-1}
          className="flex flex-1 flex-col pt-4 pb-10 focus:outline-none sm:pt-6"
        >
          <Suspense fallback={<ClipEditorSkeleton heading="h1" />}>
            <ClipEditor />
          </Suspense>
        </main>
      </div>
    </>
  );
}
