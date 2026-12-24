import { env } from "cloudflare:workers";

/** The catalog, counting each D1 round trip a session makes: a batch, or a statement run
 * alone. */
export function countTrips() {
  let trips = 0;
  const alone = new Set<PropertyKey>(["run", "first", "all", "raw"]);
  const statement = (inner: D1PreparedStatement): D1PreparedStatement => {
    for (const name of alone) {
      const call = (Reflect.get(inner, name) as (...a: unknown[]) => unknown).bind(inner);
      Object.assign(inner, {
        [name]: (...a: unknown[]) => {
          trips++;
          return call(...a);
        },
      });
    }
    const bind = inner.bind.bind(inner);
    return Object.assign(inner, { bind: (...values: unknown[]) => statement(bind(...values)) });
  };
  const session = (inner: D1DatabaseSession) =>
    new Proxy(inner, {
      get(target, property) {
        if (property === "batch")
          return (statements: D1PreparedStatement[]) => {
            trips++;
            return target.batch(statements);
          };
        if (property === "prepare") return (sql: string) => statement(target.prepare(sql));
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const catalog = new Proxy(env.MAIL_CATALOG, {
    get(target, property) {
      if (property === "withSession")
        return (constraint?: D1SessionConstraint) => session(target.withSession(constraint));
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { catalog, trips: () => trips };
}
