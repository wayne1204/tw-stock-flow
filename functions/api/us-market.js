// /api/us-market — live quotes and 1D / 1H K-bar series for US index futures & semis.
// Static route takes precedence over functions/api/[route].js in Cloudflare Pages.
import { handleUsMarket } from "../../server/us-market.mjs";

export const onRequest = ctx => handleUsMarket(ctx);
