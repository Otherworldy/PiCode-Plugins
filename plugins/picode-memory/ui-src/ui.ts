const BTN =
  "inline-flex h-7 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg border border-transparent px-2 text-ui-base transition-colors disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5 [&_svg]:shrink-0";

export const BADGE =
  "inline-flex h-5 shrink-0 items-center rounded-full border border-border bg-input/20 px-2 text-ui-xs font-medium";

export const BTN_PRIMARY = `${BTN} bg-primary text-primary-foreground hover:bg-primary/80`;

export const BTN_OUTLINE = `${BTN} border-border text-foreground hover:border-border-hover hover:bg-hover`;

export const BTN_DESTRUCTIVE = `${BTN} bg-destructive text-destructive-foreground hover:bg-destructive/90`;

export const BTN_GHOST_SM =
  "inline-flex h-6 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-transparent px-2 text-ui-base text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground [&_svg]:size-3.5 [&_svg]:shrink-0";

export const BTN_GHOST_ICON =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-transparent text-foreground transition-colors hover:bg-hover disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0";

export const INPUT =
  "w-full min-w-0 rounded-lg border border-input-border bg-input text-foreground outline-none transition-colors placeholder:text-foreground-subtlest hover:border-input-border-hover focus-visible:border-input-border-focused disabled:pointer-events-none disabled:opacity-50";