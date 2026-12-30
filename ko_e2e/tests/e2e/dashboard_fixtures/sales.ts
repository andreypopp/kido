import { id, obj, service, str } from "ko:app/tools";

const order = obj(
  { id: id("Order"), customer: str({ title: "Customer", description: "Who pays." }) },
  { title: "Orders", description: "Orders of the shop." },
);

export default service("sales", {
  title: "Sales",
  tables: { Order: { schema: order, indexes: [["customer"]] } },
  async start(service) {
    await service.execute(`INSERT INTO "sales.Order" (customer) VALUES ($1)`, ["Ada"]);
  },
});
