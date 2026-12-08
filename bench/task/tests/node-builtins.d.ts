// The starter keeps its devDependencies to vite, typescript and @playwright/test,
// so @types/node is not installed. The test helpers only need a few Node
// builtins, and this shorthand declaration types them as `any` so that
// `npm run typecheck` stays green without an extra dependency. Game code in
// src/ runs in the browser and does not use these modules.
declare module "node:*";
