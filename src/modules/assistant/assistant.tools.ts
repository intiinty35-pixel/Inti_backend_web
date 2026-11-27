import type { Property } from "../properties/domain/property";
import { NAVIGATION_TARGETS } from "./assistant.knowledge";

/** Tipo de cambio oficial aproximado, usado solo para ordenar y filtrar precios en monedas distintas. */
const BOB_PER_USD = 6.96;

export interface ListingCard {
  id: string;
  title: string;
  href: string;
  price: number;
  currency: string;
  operationType: string;
  propertyType: string;
  location: string;
  bedrooms?: number;
  area?: number;
  cover: string | null;
}

export type AssistantAction =
  | { type: "listings"; items: ListingCard[] }
  | { type: "navigate"; path: string; label: string }
  | { type: "publish_draft"; draft: PublicationDraft };

export interface PublicationDraft {
  operationType: string;
  propertyType: string;
  title: string;
  description: string;
  price: number;
  currency: "BOB" | "USD";
  negotiable: boolean;
  department: string;
  province: string;
  district: string;
  address: string;
  totalArea?: number;
  constructedArea?: number;
  bedrooms?: number;
  bathrooms?: number;
  parkingSpaces?: number;
}

const OPERATIONS = ["SALE", "RENT", "TEMPORARY_RENT", "TRANSFER", "ANTICRETICO"];
const PROPERTY_TYPES = ["APARTMENT", "HOUSE", "LAND", "OFFICE", "COMMERCIAL", "ROOM", "WAREHOUSE", "PARKING"];

const fold = (value: string) => value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)) ? Number(value) : undefined);
const str = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");
const toBob = (price: number, currency: string) => (currency === "USD" ? price * BOB_PER_USD : price);
const inCurrency = (price: number, from: string, to: string) => (from === to ? price : to === "BOB" ? price * BOB_PER_USD : price / BOB_PER_USD);

export function searchProperties(properties: Property[], args: Record<string, unknown>): { total: number; items: ListingCard[] } {
  const location = fold(str(args.location, 80));
  const operation = args.operation === "SALE" || args.operation === "RENT" || args.operation === "ANTICRETICO" ? args.operation : undefined;
  const type = PROPERTY_TYPES.includes(args.propertyType as string) ? (args.propertyType as string) : undefined;
  const currency = args.currency === "USD" ? "USD" : "BOB";
  const min = num(args.minPrice);
  const max = num(args.maxPrice);
  const bedrooms = num(args.minBedrooms);
  const limit = Math.min(Math.max(Math.trunc(num(args.limit) ?? 5), 1), 6);

  const matches = properties.filter((property) => {
    if (property.status !== "PUBLISHED") return false;
    if (operation === "SALE" && property.operationType !== "SALE") return false;
    if (operation === "RENT" && !["RENT", "TEMPORARY_RENT"].includes(property.operationType)) return false;
    if (operation === "ANTICRETICO" && property.operationType !== "ANTICRETICO") return false;
    if (type && property.propertyType !== type) return false;
    if (location) {
      const haystack = fold([property.location.district, property.location.province, property.location.department, property.location.sector, property.location.address].filter(Boolean).join(" "));
      if (!haystack.includes(location)) return false;
    }
    const price = inCurrency(property.price, property.currency, currency);
    if (min != null && price < min) return false;
    if (max != null && price > max) return false;
    if (bedrooms != null && (property.details.bedrooms ?? 0) < bedrooms) return false;
    return true;
  });

  const sort = args.sort;
  matches.sort((a, b) => {
    if (sort === "price_asc") return toBob(a.price, a.currency) - toBob(b.price, b.currency);
    if (sort === "price_desc") return toBob(b.price, b.currency) - toBob(a.price, a.currency);
    return Date.parse(b.createdAt) - Date.parse(a.createdAt);
  });

  return {
    total: matches.length,
    items: matches.slice(0, limit).map((property) => ({
      id: property.id,
      title: property.title,
      href: `/properties/${encodeURIComponent(property.slug)}`,
      price: property.price,
      currency: property.currency,
      operationType: property.operationType,
      propertyType: property.propertyType,
      location: [property.location.district, property.location.department].filter(Boolean).join(", "),
      ...(property.details.bedrooms != null ? { bedrooms: property.details.bedrooms } : {}),
      ...((property.details.totalArea ?? property.details.constructedArea) != null ? { area: property.details.totalArea ?? property.details.constructedArea } : {}),
      cover: (property.media.find((photo) => photo.isCover) ?? property.media[0])?.url ?? null,
    })),
  };
}

/** Solo rutas internas conocidas o fichas de propiedad/proyecto con un slug válido. */
export function resolveNavigation(args: Record<string, unknown>): { path: string; label: string } | null {
  const raw = str(args.path, 200).split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  const known = raw in NAVIGATION_TARGETS;
  const detail = /^\/(properties|projects)\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,120}$/.test(raw) && !["/properties/new", "/projects/new", "/projects/manage"].includes(raw);
  if (!known && !detail) return null;
  return { path: raw, label: str(args.label, 40) || "Ir ahora" };
}

/** Valida y normaliza el borrador; devuelve la lista de campos que aún faltan o son inválidos. */
export function buildDraft(args: Record<string, unknown>): { draft?: PublicationDraft; problems: string[] } {
  const problems: string[] = [];
  const operationType = OPERATIONS.includes(args.operationType as string) ? (args.operationType as string) : "";
  const propertyType = PROPERTY_TYPES.includes(args.propertyType as string) ? (args.propertyType as string) : "";
  const title = str(args.title, 100);
  const description = str(args.description, 5000);
  const price = num(args.price);
  const currency = args.currency === "USD" || args.currency === "BOB" ? args.currency : undefined;
  const department = str(args.department, 80);
  const province = str(args.province, 80) || department;
  const district = str(args.district, 80);
  const address = str(args.address, 160);

  if (!operationType) problems.push("operationType");
  if (!propertyType) problems.push("propertyType");
  if (!title) problems.push("title");
  if (description.length < 100) problems.push("description (mínimo 100 caracteres)");
  if (price == null || price < 1) problems.push("price");
  if (!currency) problems.push("currency");
  if (!department) problems.push("department");
  if (!district) problems.push("district");
  if (!address) problems.push("address");
  if (problems.length > 0 || price == null || !currency) return { problems };

  const optional = (key: string, integer = false) => {
    const value = num(args[key]);
    if (value == null || value < (integer ? 0 : 1)) return {};
    return { [key]: integer ? Math.trunc(value) : value };
  };
  return {
    problems,
    draft: {
      operationType, propertyType, title, description, price, currency,
      negotiable: args.negotiable === true,
      department, province, district, address,
      ...optional("totalArea"), ...optional("constructedArea"),
      ...optional("bedrooms", true), ...optional("bathrooms", true), ...optional("parkingSpaces", true),
    },
  };
}
