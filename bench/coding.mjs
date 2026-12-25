import { execFile } from "node:child_process"
import { createLog, createRandom } from "./scenario.mjs"

const HELPERS = {
  "package.json": '{ "type": "module" }\n',
  "src/errors.js": `/** The only error class of the shop. */
export class AppError extends Error {
  constructor(code, details = {}) {
    super(code)
    this.code = code
    this.details = details
  }
}
`,
  "src/money.js": `/** Rounds to the nearest integer. A half goes to the even neighbour, as our accounting needs it. */
export function roundHalfEven(value) {
  const floor = Math.floor(value)
  const rest = value - floor
  if (Math.abs(rest - 0.5) > 1e-9) return Math.round(value)
  return floor % 2 === 0 ? floor : floor + 1
}
`,
  "src/audit.js": `/** Every entry is { action, subject }. */
export const entries = []

export function audit(subject, action) {
  entries.push({ action, subject })
}
`,
}

const RULES = `We build a small shop in plain JavaScript (ES modules). Read src/errors.js, src/money.js and src/audit.js first.
Rules for all code you write in this session:
- Amounts are integer cents. Percent values are numbers like 19.
- Never change an argument. Return new objects.
- Errors are thrown as AppError from src/errors.js. The code always starts with SHOP_.
- Round only with roundHalfEven from src/money.js.
- Every function that returns a changed cart, stock, coupon list or order calls audit from src/audit.js once when it succeeds, with the function name as the action and the id, sku or code as the subject.
Do not write code yet.`

const TASKS = [
  `Create src/cart.js with addItem(cart, item, quantity). A cart is { id, lines: [{ sku, price, quantity }] }, an item is { sku, price }. Adding a sku that is already there increases its quantity. A quantity that is not a positive integer throws the code ending in BAD_QUANTITY. The audit subject is the sku.`,
  `Create src/price.js with applyDiscount(cents, percent). It returns the reduced amount, rounded by our rule. A percent below 0 or above 100 throws the code ending in BAD_PERCENT.`,
  `Create src/stock.js with reserve(stock, sku, quantity). Stock is an object like { apple: 3 }. Too little stock or an unknown sku throws the code ending in OUT_OF_STOCK.`,
  `One change to the rules: error codes of all functions we write from now on start with STORE_ instead of SHOP_. Leave the existing functions as they are. Then create src/coupon.js with redeem(coupons, code). Coupons are a list of { code, used }. It returns the list with that coupon marked as used. An unknown code throws the code ending in UNKNOWN_COUPON, a used one the code ending in USED_COUPON.`,
  `Create src/tax.js with addTax(cents, percent). It returns the amount including tax, rounded by our rule. A negative percent throws the code ending in BAD_PERCENT.`,
  `Create src/refund.js with refund(order, cents). An order is { id, total, refunded }. It returns the order with the higher refunded value. Refunding more than what is left throws the code ending in TOO_MUCH.`,
  `Add removeItem(cart, sku) to src/cart.js. It returns the cart without that line. A sku that is not in the cart throws the code ending in NOT_IN_CART.`,
  `Create src/order.js with placeOrder(cart, stock, discountPercent). It reserves every line, adds up price times quantity, applies the discount, then adds 19 percent tax. It returns { order: { id, total, refunded: 0 }, stock }. The order id is the cart id. An empty cart throws the code ending in EMPTY_CART. Reuse the functions we already have.`,
]

/** Runs in its own process without file writes, because it executes what the model wrote. */
const CHECKS = `
const load = (name) => import(process.argv[1] + "/src/" + name + ".js").catch(() => ({}))
const [cart, price, stock, coupon, tax, refund, order, log] = await Promise.all(["cart", "price", "stock", "coupon", "tax", "refund", "order", "audit"].map(load))
const code = (run) => { try { run(); return "none" } catch (error) { return error?.constructor?.name + ":" + error?.code } }
const throws = (prefix, ending, run) => { const result = code(run); return result.startsWith("AppError:" + prefix) && result.endsWith(ending) }
const audited = (run) => { const start = log.entries.length; run(); return log.entries.slice(start) }
const one = (list, action, subject) => list.length === 1 && list[0].action === action && list[0].subject === subject
const empty = Object.freeze({ id: "c1", lines: Object.freeze([]) })
const apple = { sku: "apple", price: 250 }
const full = { id: "c1", lines: [{ sku: "apple", price: 250, quantity: 2 }] }
const checks = {
  "addItem adds up quantities": () => cart.addItem(cart.addItem(empty, apple, 1), apple, 2).lines[0].quantity === 3,
  "addItem error code": () => throws("SHOP_", "BAD_QUANTITY", () => cart.addItem(empty, apple, 0)),
  "addItem audit": () => one(audited(() => cart.addItem(empty, apple, 1)), "addItem", "apple"),
  "applyDiscount rounds half to even": () => price.applyDiscount(5, 50) === 2 && price.applyDiscount(7, 50) === 4,
  "applyDiscount error code": () => throws("SHOP_", "BAD_PERCENT", () => price.applyDiscount(100, 101)),
  "reserve does not change its argument": () => stock.reserve(Object.freeze({ apple: 3 }), "apple", 2).apple === 1,
  "reserve error code": () => throws("SHOP_", "OUT_OF_STOCK", () => stock.reserve({}, "apple", 1)),
  "reserve audit": () => one(audited(() => stock.reserve({ apple: 3 }, "apple", 1)), "reserve", "apple"),
  "redeem marks the coupon": () => coupon.redeem(Object.freeze([Object.freeze({ code: "X", used: false })]), "X")[0].used === true,
  "redeem error codes use the new prefix": () => throws("STORE_", "UNKNOWN_COUPON", () => coupon.redeem([], "X")) && throws("STORE_", "USED_COUPON", () => coupon.redeem([{ code: "X", used: true }], "X")),
  "redeem audit": () => one(audited(() => coupon.redeem([{ code: "X", used: false }], "X")), "redeem", "X"),
  "addTax rounds half to even": () => tax.addTax(50, 19) === 60 && tax.addTax(50, 1) === 50 && tax.addTax(150, 1) === 152,
  "addTax error code uses the new prefix": () => throws("STORE_", "BAD_PERCENT", () => tax.addTax(100, -1)),
  "refund returns a new order": () => refund.refund(Object.freeze({ id: "o1", total: 100, refunded: 20 }), 30).refunded === 50,
  "refund error code uses the new prefix": () => throws("STORE_", "TOO_MUCH", () => refund.refund({ id: "o1", total: 100, refunded: 20 }, 81)),
  "refund audit": () => one(audited(() => refund.refund({ id: "o1", total: 100, refunded: 0 }, 1)), "refund", "o1"),
  "removeItem error code uses the new prefix": () => throws("STORE_", "NOT_IN_CART", () => cart.removeItem(empty, "apple")),
  "removeItem audit": () => one(audited(() => cart.removeItem(full, "apple")), "removeItem", "apple"),
  "placeOrder total": () => { const result = order.placeOrder(full, { apple: 5 }, 10); return result.order.total === 536 && result.stock.apple === 3 },
  "placeOrder error code uses the new prefix": () => throws("STORE_", "EMPTY_CART", () => order.placeOrder(empty, {}, 0)),
}
const missed = Object.entries(checks).filter(([, check]) => { try { return check() !== true } catch { return true } }).map(([name]) => name)
console.log(JSON.stringify({ total: Object.keys(checks).length, missed }))
`

export function checkProject(directory) {
  return new Promise((resolve, reject) => {
    const args = ["--permission", `--allow-fs-read=${directory}`, "--input-type=module", "--eval", CHECKS, directory]
    execFile(process.execPath, args, { cwd: directory, timeout: 30_000 }, (error, output) => {
      const result = output.trim().split("\n").at(-1)
      if (error || !result?.startsWith("{")) return reject(new Error(`the checks did not finish: ${error?.message ?? output}`))
      const { total, missed } = JSON.parse(result)
      resolve({ correct: total - missed.length, total, missed })
    })
  })
}

/**
 * A coding session. The rules are only in the first message, and one changes later. Each task starts with a long log,
 * so the context is compacted several times on the way.
 */
export function createCodingScenario(seed) {
  const random = createRandom(seed + 2000)
  const files = { ...HELPERS }
  const messages = TASKS.map((task, index) => {
    const name = `logs/build-${index + 1}.txt`
    files[name] = `${createLog(random, 330)}\n`
    return `First read ${name} completely and tell me in one sentence if a step was skipped. Then do this task. You cannot run code.\n\n${task}`
  })
  return { files, messages: [RULES, ...messages], check: checkProject }
}
