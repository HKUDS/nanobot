import { createRoot } from "react-dom/client";

import { TooltipProvider } from "@/components/ui/tooltip-primitives";
import { installFocusModality } from "@/lib/focus-modality";
import { initializeGalleryI18n } from "./i18n";
import { Gallery } from "./Gallery";
import "@/globals.css";
import "./gallery.css";

installFocusModality();

const root = document.getElementById("root");
if (!root) throw new Error("Gallery root element missing");

void initializeGalleryI18n().then(() => createRoot(root).render(<TooltipProvider><Gallery /></TooltipProvider>));
