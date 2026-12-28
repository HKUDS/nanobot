export interface FocusModalityViolation {
  file: string;
  line: number;
  selector: string;
  reason: string;
}

export function isSelectorGatedOnKeyboardModality(selector: string): boolean;
export function isStrictTextEntryFocusSelector(selector: string, allowKeyboardBranch?: boolean): boolean;
export function findCssFocusModalityViolations(cssText: string, filePath?: string): FocusModalityViolation[];
export function findRepoFocusModalityViolations(repoRoot: string): FocusModalityViolation[];
