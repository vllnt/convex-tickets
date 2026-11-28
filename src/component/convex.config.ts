import rateLimiter from "@convex-dev/rate-limiter/convex.config.js";
import { defineComponent } from "convex/server";

/** The tickets component definition. Pass it to `app.use()` in the host's `convex.config.ts`; it mounts its own rate-limiter child. */
const component = defineComponent("tickets");

component.use(rateLimiter);

export default component;
