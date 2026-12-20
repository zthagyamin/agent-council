import { useDroppable } from "@dnd-kit/core";
import type { ReactNode } from "react";

export function SidebarFolderDropTarget({
  id,
  children,
}: {
  id: string;
  children: (state: { ref: (element: HTMLElement | null) => void; isOver: boolean }) => ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return children({ ref: setNodeRef, isOver });
}
