// The NVT Essentials price list as the server sends it (GET /plans). Prices are
// per computer, per month; the tier follows from Home/Business and the number
// of computers. Nothing here holds a price: it always comes from the server.

export type PlanCategory = "home" | "business";

export type Plan = {
  name: string;
  label: string;
  category: PlanCategory;
  price: number;
  minComputers: number;
  maxComputers: number | null;
  custom: boolean;
  features: string[];
};

export type PlanChoice = { category: PlanCategory; computers: number };

export const CATEGORY_LABELS: Record<PlanCategory, string> = { home: "Home", business: "Business" };

export const money = (amount: number) => `$${amount.toFixed(amount % 1 === 0 ? 0 : 2)}`;

export const computersText = (count: number) => `${count} computer${count === 1 ? "" : "s"}`;

// "1 computer", "3 to 5 computers", "11 or more computers"
export const rangeText = (plan: Plan) => {
  if (plan.maxComputers === null) return `${plan.minComputers} or more computers`;
  if (plan.minComputers === plan.maxComputers) return computersText(plan.minComputers);
  return `${plan.minComputers} to ${plan.maxComputers} computers`;
};

export const tierFor = (plans: Plan[], { category, computers }: PlanChoice) =>
  plans.find(
    (plan) =>
      plan.category === category &&
      computers >= plan.minComputers &&
      (plan.maxComputers === null || computers <= plan.maxComputers),
  );

export const totalFor = (plan: Plan, computers: number) => plan.price * computers;

// Largest number of computers that can be bought online in a category.
export const maxOnline = (plans: Plan[], category: PlanCategory) =>
  Math.max(1, ...plans.filter((plan) => plan.category === category && !plan.custom).map((plan) => plan.maxComputers || 1));

// Names for plans that are no longer sold, for accounts still on them.
const OLDER_PLANS: Record<string, string> = { free: "Free", pro: "Plus", enterprise: "Complete" };

export const planLabel = (name?: string | null, plans: Plan[] = []) => {
  if (!name) return "";
  return plans.find((plan) => plan.name === name)?.label || OLDER_PLANS[name] || name;
};

// Reads ?plan=<name or home|business>&computers=<n> from a link.
export const choiceFromQuery = (params: URLSearchParams, plans: Plan[]): PlanChoice => {
  const wanted = params.get("plan") || "";
  const named = plans.find((plan) => plan.name === wanted);
  const category: PlanCategory = named?.category || (wanted === "business" ? "business" : "home");
  const asked = Number(params.get("computers")) || named?.minComputers || 1;
  return { category, computers: Math.min(Math.max(1, Math.round(asked)), maxOnline(plans, category)) };
};
