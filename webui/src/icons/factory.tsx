import { forwardRef, type ForwardRefExoticComponent, type ReactNode, type RefAttributes, type SVGProps } from "react";

export interface IconProps extends SVGProps<SVGSVGElement> {
  size?: number | string;
  absoluteStrokeWidth?: boolean;
}

export type IconComponent = ForwardRefExoticComponent<IconProps & RefAttributes<SVGSVGElement>>;

interface IconOptions {
  viewBox?: "0 0 16 16" | "0 0 24 24";
  defaultStrokeWidth?: number;
  productName?: string;
  defaultFill?: string;
}

export function createIcon(
  name: string,
  drawing: ReactNode,
  { viewBox = "0 0 16 16", defaultStrokeWidth = viewBox === "0 0 24 24" ? 1.5 : 1.25, productName, defaultFill = "none" }: IconOptions = {},
): IconComponent {
  const Icon = forwardRef<SVGSVGElement, IconProps>(
    (
      {
        size,
        color = "currentColor",
        strokeWidth = defaultStrokeWidth,
        absoluteStrokeWidth,
        fill = defaultFill,
        className,
        children,
        "aria-label": ariaLabel,
        role,
        ...props
      },
      ref,
    ) => (
      <svg
        ref={ref}
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox={viewBox}
        fill={fill}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect={absoluteStrokeWidth ? "non-scaling-stroke" : undefined}
        aria-hidden={ariaLabel || role ? undefined : true}
        aria-label={ariaLabel}
        role={role}
        className={className}
        data-icon={name}
        data-product-icon={productName}
        {...props}
      >
        {drawing}
        {children}
      </svg>
    ),
  );
  Icon.displayName = name;
  return Icon;
}
