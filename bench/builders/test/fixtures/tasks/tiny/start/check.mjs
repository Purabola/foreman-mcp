// The fixture's visible check: add() exists.
import { add } from "./src/add.js";
if (typeof add !== "function") { console.error("add is not a function"); process.exit(1); }
console.log("check ok");
