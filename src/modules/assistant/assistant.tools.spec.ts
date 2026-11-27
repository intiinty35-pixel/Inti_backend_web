import type { Property } from "../properties/domain/property";
import { buildDraft, resolveNavigation, searchProperties } from "./assistant.tools";

const base = (over: Partial<Property> & { id: string; price: number }): Property => ({
  slug: over.id, createdByRole: "USER", operationType: "SALE", propertyType: "HOUSE", title: over.id, description: "", currency: "USD",
  location: { department: "Santa Cruz", province: "Andrés Ibáñez", district: "Equipetrol", address: "Calle 1", approximateLocation: true },
  details: { bedrooms: 3 }, media: [{ url: "https://img/x.jpg", isCover: true }], status: "PUBLISHED", createdAt: "2026-01-01", updatedAt: "2026-01-01", ...over,
});

describe("searchProperties", () => {
  const list = [
    base({ id: "caro", price: 200000 }),
    base({ id: "barato-bob", price: 500000, currency: "BOB" }),
    base({ id: "borrador", price: 1, status: "DRAFT" }),
    base({ id: "cochabamba", price: 100, location: { department: "Cochabamba", province: "x", district: "Cala Cala", address: "a", approximateLocation: true } }),
  ];

  it("ordena por precio comparando monedas, ignora borradores y filtra por zona sin acentos", () => {
    const result = searchProperties(list, { location: "santa cruz", sort: "price_asc" });
    expect(result.items.map((item) => item.href)).toEqual(["/properties/barato-bob", "/properties/caro"]);
    expect(searchProperties(list, { location: "Andres" }).total).toBe(2);
    expect(searchProperties(list, { location: "cala" }).items[0].href).toBe("/properties/cochabamba");
  });
});

describe("resolveNavigation", () => {
  it("acepta rutas conocidas y fichas, rechaza el resto", () => {
    expect(resolveNavigation({ path: "/plans/" })?.path).toBe("/plans");
    expect(resolveNavigation({ path: "/properties/casa-bonita?x=1" })?.path).toBe("/properties/casa-bonita");
    expect(resolveNavigation({ path: "/admin/users" })).toBeNull();
    expect(resolveNavigation({ path: "https://evil.com" })).toBeNull();
  });
});

describe("buildDraft", () => {
  const valid = { operationType: "SALE", propertyType: "HOUSE", title: "Casa", description: "x".repeat(120), price: "120000", currency: "USD", department: "Santa Cruz", district: "Equipetrol", address: "Calle 1", bedrooms: 3 };
  it("normaliza un borrador completo y señala lo que falta", () => {
    expect(buildDraft(valid).draft).toMatchObject({ price: 120000, province: "Santa Cruz", bedrooms: 3, negotiable: false });
    expect(buildDraft({ ...valid, description: "corta", address: "" }).problems).toEqual(["description (mínimo 100 caracteres)", "address"]);
  });
});
