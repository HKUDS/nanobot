import { createContext } from "react";

export const ExecSessionCommandsContext = createContext<ReadonlyMap<string, string>>(new Map());
