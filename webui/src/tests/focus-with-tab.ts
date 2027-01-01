import { fireEvent } from "@testing-library/react";

export function focusWithTab(target: HTMLElement) {
  fireEvent.keyDown(document, { key: "Tab" });
  fireEvent.focus(target);
  fireEvent.keyUp(target, { key: "Tab" });
}
