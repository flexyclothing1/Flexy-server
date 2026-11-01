// Adds 5 demo suppliers for manual testing. Safe to re-run: skips any
// company name that already exists.
// Run: npx tsx src/scripts/seedSuppliers.ts
import { prisma } from "../app/lib/prisma";

const suppliers = [
  { name: "Rahim Uddin", companyName: "Apex Footwear Supply", email: "rahim@apexsupply.test", phone: "01711000001", address: "12 Tejgaon I/A", city: "Dhaka", country: "Bangladesh", openingBalance: 25000 },
  { name: "Karim Hossain", companyName: "Bengal Leather Works", email: "karim@bengalleather.test", phone: "01811000002", address: "45 Hazaribagh Road", city: "Dhaka", country: "Bangladesh", openingBalance: 0 },
  { name: "Nusrat Jahan", companyName: "Chattogram Sole Traders", email: "nusrat@ctgsole.test", phone: "01911000003", address: "7 Agrabad C/A", city: "Chattogram", country: "Bangladesh", openingBalance: 12500.5 },
  { name: "Tanvir Ahmed", companyName: "Delta Packaging Ltd", email: "tanvir@deltapack.test", phone: "01611000004", address: "88 Tongi Industrial Area", city: "Gazipur", country: "Bangladesh", vatNumber: "BIN-004512", openingBalance: 0 },
  { name: "Sadia Islam", companyName: "Eastern Lace & Thread", email: "sadia@easternlace.test", phone: "01511000005", address: "3 Nawabpur Road", city: "Dhaka", country: "Bangladesh", openingBalance: 4800 },
];

async function main() {
  let created = 0;
  for (const supplier of suppliers) {
    const exists = await prisma.supplier.findFirst({
      where: { companyName: { equals: supplier.companyName, mode: "insensitive" } },
    });
    if (exists) continue;
    await prisma.supplier.create({ data: supplier });
    created++;
  }
  console.log(`Seeded ${created} supplier(s), skipped ${suppliers.length - created}.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
