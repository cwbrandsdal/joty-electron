import App from "@/App";
import { installFileDrop } from "./desktop/file-drop";
import { renderDesktop } from "./desktop/render";
import "./index.css";

if (window.joty?.window === "main") installFileDrop(window.joty);
renderDesktop(<App />);
