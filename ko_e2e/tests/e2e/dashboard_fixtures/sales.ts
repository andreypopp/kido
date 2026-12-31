import { arr, id, obj, opt, service, str } from "ko:app/data";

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
  async start(service) {
    await service.execute(`INSERT INTO "sales.Order" (customer, tags, address) VALUES ($1, $2, $3)`,
      ["Ada", ["vip"], { city: "Bern" }]);
  },
});
