import { PartBoundary } from "@/joty/shell/PartBoundary";
import { QuickCapturePage } from "@/pages/quick-capture-page";
import { renderDesktop } from "./desktop/render";

// The hotkey can arrive before the hidden window has warmed up. Mount the
// slip directly so a cold press never waits for a lazy route to be revealed.
renderDesktop(
  <PartBoundary part="Quick capture" layout="full">
    <QuickCapturePage />
  </PartBoundary>,
);
