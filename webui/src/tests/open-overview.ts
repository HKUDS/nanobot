import { fireEvent, screen } from "@testing-library/react";

export function openOverview() {
  if (!screen.queryByTestId("mission-control-view")) {
    fireEvent.click(screen.getByTestId("topbar-overview-button"));
  }
  return screen.findByTestId("mission-control-view");
}
