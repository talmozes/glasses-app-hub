// Strongly consistent storage for the food log (src/food.js): one Durable Object for Tal, one day per
// key "day:<YYYY-MM-DD>". KV reads can be stale right after a write, which showed as a deleted meal
// still counted in today's macros (20 Dec 2026). Bound as FOOD_LOG in wrangler.jsonc.
import { DurableObject } from "cloudflare:workers";

export class FoodLog extends DurableObject {
  async getDay(date) {
    return (await this.ctx.storage.get(`day:${date}`)) || null;
  }
  async putDay(date, day) {
    await this.ctx.storage.put(`day:${date}`, day);
  }
}
