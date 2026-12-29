// /api/tw-quote — live price-only proxy for Taiwan indices (TAIEX/TPEx) and individual stocks.
// Static route takes precedence over functions/api/[route].js in Cloudflare Pages.
import { handleTwQuote } from "../../server/tw-quote.mjs";

export const onRequest = ctx => handleTwQuote(ctx);
