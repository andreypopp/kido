import { id, obj, str, enrollAndConnect } from "ko:app/tools";

const order = obj(
  { id: id("Order"), customer: str({ title: "Customer", description: "Who pays." }) },
  { title: "Orders", description: "Orders of the shop." },
);

export async function main() {
  const service = await enrollAndConnect("sales", { title: "Sales" });
  try {
    await service.define("Order", order);
    await service.execute(`INSERT INTO "sales.Order" (customer) VALUES ($1)`, ["Ada"]);
    await service.ready();
    return service;
  } catch (error) {
    await service.close();
    throw error;
  }
}
