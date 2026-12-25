import { forwardRef } from "react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { ChevronRight, Circle } from "@/icons";
import { cn } from "@/lib/utils";
import { floatingItemClassName, floatingItemFocusClassName } from "./floating-surface";
import { useFloatingLayer } from "./floating-portal";
import { layerPart } from "./layer-parts";
import { Scrollbar } from "./scrollbar";

export const DropdownMenu = Menu.Root;
export const DropdownMenuTrigger = Menu.Trigger;
export const DropdownMenuRadioGroup = Menu.RadioGroup;
export const DropdownMenuSub = Menu.Sub;
export const DropdownMenuSeparator = layerPart(Menu.Separator, "-mx-1.5 my-1.5 h-px bg-border/50");

const item = `${floatingItemClassName} ${floatingItemFocusClassName} cursor-default data-[disabled]:pointer-events-none data-[disabled]:opacity-50`;
const subTrigger = "group/subtrigger data-[state=open]:bg-foreground/[0.055] data-[state=open]:text-foreground dark:data-[state=open]:bg-white/[0.08]";
const label = "px-2.5 pb-1.5 pt-1 text-[12px] font-semibold text-muted-foreground";
type Inset = { inset?: boolean };

export const DropdownMenuItem = forwardRef<HTMLDivElement, Menu.DropdownMenuItemProps & Inset & {
  tone?: "default" | "destructive";
}>(({ className, inset, tone, ...props }, ref) => (
  <Menu.Item ref={ref} {...props} className={cn(item, inset && "ps-8",
    tone === "destructive" && "text-destructive focus:text-destructive", className)} />
));
DropdownMenuItem.displayName = Menu.Item.displayName;

export const DropdownMenuLabel = forwardRef<HTMLDivElement, Menu.DropdownMenuLabelProps & Inset>(
  ({ className, inset, ...props }, ref) => <Menu.Label ref={ref} {...props} className={cn(label, inset && "ps-8", className)} />,
);
DropdownMenuLabel.displayName = Menu.Label.displayName;

export const DropdownMenuSubTrigger = forwardRef<HTMLDivElement, Menu.DropdownMenuSubTriggerProps & Inset>(
  ({ className, inset, children, ...props }, ref) => (
    <Menu.SubTrigger ref={ref} {...props} className={cn(item, subTrigger, inset && "ps-8", className)}>
      {children}
      <ChevronRight aria-hidden
        className="ms-auto h-3.5 w-3.5 text-muted-foreground transition-[color,transform] duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none rtl:rotate-180 group-focus/subtrigger:text-foreground motion-safe:group-focus/subtrigger:translate-x-0.5 motion-safe:rtl:group-focus/subtrigger:-translate-x-0.5 group-data-[state=open]/subtrigger:text-foreground/75 motion-safe:group-data-[state=open]/subtrigger:translate-x-0.5 motion-safe:rtl:group-data-[state=open]/subtrigger:-translate-x-0.5" />
    </Menu.SubTrigger>
  ),
);
DropdownMenuSubTrigger.displayName = Menu.SubTrigger.displayName;

export const DropdownMenuRadioItem = forwardRef<HTMLDivElement, Menu.DropdownMenuRadioItemProps & {
  indicatorPosition?: "start" | "end";
}>(({ className, children, indicatorPosition = "start", ...props }, ref) => {
  const end = indicatorPosition === "end";
  const indicator = (
    <span className={`absolute ${end ? "end-2.5" : "start-2.5"} flex h-3.5 w-3.5 items-center justify-center`}>
      <Menu.ItemIndicator className="motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-50 motion-safe:duration-150">
        <Circle className="h-2 w-2 fill-current" />
      </Menu.ItemIndicator>
    </span>
  );
  return (
    <Menu.RadioItem {...props} ref={ref} className={cn(item, end ? "ps-2.5 pe-8" : "ps-8 pe-2.5", className)}>
      {!end && indicator}
      {children}
      {end && indicator}
    </Menu.RadioItem>
  );
});
DropdownMenuRadioItem.displayName = Menu.RadioItem.displayName;

const menuSize = "origin-[var(--radix-dropdown-menu-content-transform-origin)] max-h-[min(var(--radix-dropdown-menu-content-available-height),28rem)] min-w-[10rem]";
const subMenuSize = "origin-[var(--radix-dropdown-menu-content-transform-origin)] max-h-[min(var(--radix-dropdown-menu-content-available-height),22rem)] min-w-[11.5rem] overflow-y-auto";

type ContentProps = Menu.DropdownMenuContentProps & { portalContainer?: HTMLElement | null };
function menuContent<P extends ContentProps>(Content: typeof Menu.Content | typeof Menu.SubContent) {
  const sub = Content === Menu.SubContent;
  const Panel = forwardRef<HTMLDivElement, P>((input, ref) => {
    const { className, sideOffset = sub ? 8 : 4, portalContainer, children, ...props }: ContentProps = input;
    const { container, surface } = useFloatingLayer("overlay", ref, sub ? subMenuSize : menuSize, className, portalContainer);
    if (sub && props.alignOffset === undefined) props.alignOffset = -6;
    return (
      <Menu.Portal container={container}>
        <Content {...surface} sideOffset={sideOffset} collisionBoundary={sub ? undefined : container} {...props}>
          <Scrollbar compact />
          {children}
        </Content>
      </Menu.Portal>
    );
  });
  Panel.displayName = Content.displayName;
  return Panel;
}

export const DropdownMenuContent = menuContent<ContentProps>(Menu.Content);
export const DropdownMenuSubContent = menuContent<Menu.DropdownMenuSubContentProps>(Menu.SubContent);
