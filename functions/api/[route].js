// /api/config, /api/login, /api/logout, /api/me, /api/favourites
// One dynamic route for all five; the implementation is server/account.mjs.
import { handle } from "../../server/account.mjs";

export const onRequest = ctx => handle(ctx.params.route, ctx);
