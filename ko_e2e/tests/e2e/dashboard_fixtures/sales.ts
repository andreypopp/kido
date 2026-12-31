import { arr, id, obj, opt, service, str, tool } from "ko:app/data";

const order = obj(
  {
    id: id("Order"), customer: str({ title: "Customer", description: "Who pays." }),
    tags: opt(arr(str())), address: opt(obj({ city: str() })),
  },
  { title: "Orders", description: "Orders of the shop." },
);

export default service("sales", {
  title: "Sales",
  tables: { Order: { schema: order, indexes: [["customer"]] } },
  tools: {
    add: tool({ description: "Add an order.", input: obj({ customer: str() }), output: str(),
      run: ({ customer }, ctx) => ctx.transact(async tx => { await tx.execute(`INSERT INTO "sales.Order" (customer) VALUES ($1)`, [customer]); return ctx.caller.name; }) }),
    refund: tool({ description: "Refund an order.", input: obj({}), output: str(),
      run: () => { throw new Error("The till is closed."); } }),
  },
  async start(service) {
    await service.execute(`INSERT INTO "sales.Order" (customer, tags, address) VALUES ($1, $2, $3)`,
      ["Ada", ["vip"], { city: "Bern" }]);
  },
});
