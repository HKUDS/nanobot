import { createRef } from "react";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ControlChevron } from "@/components/ui/control-chevron";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { DialogSearchRow } from "@/components/ui/search";
import { Textarea } from "@/components/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

describe("UI shape system", () => {
  it.each(["center", "bottom"] as const)("declares a scroll owner inside the %s modal boundary", (placement) => {
    render(<Dialog open><DialogContent placement={placement}>
      <DialogTitle>Long dialog</DialogTitle>
      <DialogDescription>Content that can outgrow a keyboard-fitted frame.</DialogDescription>
    </DialogContent></Dialog>);
    const dialog = screen.getByRole("dialog");
    expect(dialog.parentElement).toHaveClass("items-start", placement === "bottom" ? "overflow-clip" : "overflow-y-auto");
    if (placement === "bottom") {
      expect(dialog).toHaveClass("overflow-y-auto", "max-h-[min(85dvh,100%,var(--app-viewport-height,100dvh))]");
    }
    // The scroll owner stays inside Radix's overlay/scroll-lock boundary.
    expect(dialog.parentElement?.parentElement).toHaveAttribute("data-state", "open");
    expect(dialog).toHaveClass(placement === "bottom" ? "mt-auto" : "my-auto");
  });

  it("gives AlertDialogContent scroll ownership and visual-viewport height adaptation", () => {
    render(
      <AlertDialog open>
        <AlertDialogContent>
          <AlertDialogTitle>Confirm action</AlertDialogTitle>
          <AlertDialogDescription>Long confirmation body.</AlertDialogDescription>
        </AlertDialogContent>
      </AlertDialog>,
    );
    const alertDialog = screen.getByRole("alertdialog", { name: "Confirm action" });
    expect(alertDialog.parentElement).toHaveClass(
      "items-start",
      "overflow-y-auto",
      "overscroll-contain",
      "top-[var(--app-viewport-top,0px)]",
      "h-[var(--app-viewport-height,100%)]",
      "bottom-auto",
    );
    expect(alertDialog.parentElement?.parentElement).toHaveAttribute("data-state", "open");
    expect(alertDialog).toHaveClass("my-auto");
  });

  it("uses pill-shaped inputs and the shared radius for other controls", () => {
    render(
      <>
        <Button>Continue</Button>
        <Button size="sm" className="rounded-full">Save</Button>
        <Input aria-label="Name" />
        <Textarea aria-label="Description" />
      </>,
    );

    expect(screen.getByRole("button", { name: "Continue" })).toHaveClass("rounded-control");
    expect(screen.getByRole("button", { name: "Save" })).toHaveClass("rounded-full", "px-4");
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveClass("rounded-full", "px-4");
    expect(screen.getByRole("textbox", { name: "Description" })).toHaveClass(
      "rounded-control",
    );
  });

  it("gives dialogs and alert dialogs one shared modal radius", () => {
    const dialog = render(
      <Dialog open>
        <DialogContent showCloseButton={false}>
          <DialogTitle>Edit name</DialogTitle>
          <DialogDescription>Choose a new name.</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    expect(screen.getByRole("dialog", { name: "Edit name" })).toHaveClass("rounded-modal");
    dialog.unmount();

    render(
      <AlertDialog open>
        <AlertDialogContent>
          <AlertDialogTitle>Delete item?</AlertDialogTitle>
          <AlertDialogDescription>This cannot be undone.</AlertDialogDescription>
        </AlertDialogContent>
      </AlertDialog>,
    );
    expect(screen.getByRole("alertdialog", { name: "Delete item?" })).toHaveClass(
      "rounded-modal",
    );
  });

  it("aligns the default dialog close button on the concentric corner and reserves header clearance only when shown", () => {
    const overlay = render(
      <Dialog open>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit name</DialogTitle>
            <DialogDescription>Choose a new name.</DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Edit name" });
    expect(within(dialog).getByRole("button", { name: "Close" })).toHaveClass(
      "rounded-full",
      "h-8",
      "w-8",
      "end-4",
      "top-4",
    );
    expect(within(dialog).queryByText("Close")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("heading", { name: "Edit name" }).parentElement).toHaveClass("pe-9");
    overlay.unmount();

    render(
      <Dialog open>
        <DialogContent padding="none" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Custom dialog</DialogTitle>
            <DialogDescription>Without overlay close button.</DialogDescription>
          </DialogHeader>
          <DialogFooter chrome>
            <Button variant="secondary" size="sm">Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>,
    );
    const customDialog = screen.getByRole("dialog", { name: "Custom dialog" });
    expect(within(customDialog).queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
    expect(within(customDialog).getByRole("heading", { name: "Custom dialog" }).parentElement).not.toHaveClass("pe-9");
    expect(within(customDialog).getByRole("button", { name: "Done" }).parentElement).toHaveClass("rounded-b-modal", "px-6");
  });

  it("keeps floating surfaces and their items on the shared radius scale", () => {
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Rename</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    expect(screen.getByRole("menu")).toHaveClass("rounded-floating", "z-[60]");
    expect(screen.getByRole("menuitem", { name: "Rename" })).toHaveClass(
      "rounded-control",
    );
  });

  it("keeps ControlChevron unclipped, outline buttons bordered, search placeholders muted, and tooltips topmost", () => {
    const inputRef = createRef<HTMLInputElement>();
    const { container } = render(
      <TooltipProvider>
        <Button variant="outline">Cancel</Button>
        <ControlChevron />
        <DialogSearchRow
          inputRef={inputRef}
          label="Search topics"
          value=""
          onChange={() => {}}
          onClear={() => {}}
          hasResults={false}
        />
        <Tooltip open>
          <TooltipTrigger asChild>
            <button type="button">Info</button>
          </TooltipTrigger>
          <TooltipContent>Topmost hint</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );

    expect(screen.getByRole("button", { name: "Cancel" })).toHaveClass("border", "border-border");
    const chevron = container.querySelector('svg[data-icon="chevron-down"]');
    expect(chevron).toHaveAttribute("viewBox", "0 0 16 16");
    const searchInput = screen.getByRole("textbox", { name: "Search topics" });
    expect(searchInput).toHaveClass("placeholder:text-foreground/70", "dark:placeholder:text-foreground/85");
    expect(searchInput).not.toHaveClass("placeholder:text-foreground");
    expect(searchInput.parentElement).toHaveClass("session-search-input", "rounded-t-[inherit]");
    expect(searchInput.parentElement).not.toHaveClass("focus-within:ring-2");
    expect(screen.getByRole("tooltip").parentElement).toHaveClass("z-[100]");
  });
});
