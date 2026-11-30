import type { Metadata } from "next";
import { Suspense } from "react";

import { ClipEditor } from "@/components/editor/clip-editor";
import { ClipEditorSkeleton } from "@/components/ui/skeleton";

export const metadata: Metadata = {
  title: "Edit clip",
};

/** The clip editor: a focus page whose top bar (title, Export) comes from the editor itself. */
export default function ClipEditorPage() {
  return (
    <Suspense fallback={<ClipEditorSkeleton heading="h1" />}>
      <ClipEditor />
    </Suspense>
  );
}
