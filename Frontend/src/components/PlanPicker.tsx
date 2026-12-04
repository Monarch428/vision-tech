import { CATEGORY_LABELS, computersText, maxOnline, money, tierFor, totalFor, type Plan, type PlanCategory, type PlanChoice } from "../utils/plans";

// Home or Business, then how many computers: the tier and the monthly total
// follow from those two. Used at sign-up, during onboarding and in Billing.
export default function PlanPicker({ plans, value, onChange }: { plans: Plan[]; value: PlanChoice; onChange: (choice: PlanChoice) => void }) {
  const tier = tierFor(plans, value);
  const max = maxOnline(plans, value.category);
  const custom = plans.find((plan) => plan.category === value.category && plan.custom);

  const setCategory = (category: PlanCategory) =>
    onChange({ category, computers: Math.min(value.computers, maxOnline(plans, category)) });

  return (
    <div className="space-y-3">
      <div role="radiogroup" aria-label="Plan type" className="grid grid-cols-2 gap-2">
        {(Object.keys(CATEGORY_LABELS) as PlanCategory[]).map((category) => (
          <button
            key={category}
            type="button"
            role="radio"
            aria-checked={value.category === category}
            onClick={() => setCategory(category)}
            className={`rounded-xl border px-3 py-2 text-sm font-semibold transition-colors ${
              value.category === category ? "border-green-500 bg-green-50 text-green-800" : "border-gray-200 bg-white text-gray-700 hover:border-gray-300"
            }`}
          >
            {CATEGORY_LABELS[category]}
          </button>
        ))}
      </div>

      <label className="flex items-center justify-between gap-3 text-sm font-semibold text-black">
        Computers to cover
        <select
          value={value.computers}
          onChange={(event) => onChange({ ...value, computers: Number(event.target.value) })}
          className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-black focus:border-green-500 focus:outline-none"
        >
          {Array.from({ length: max }, (_, index) => index + 1).map((count) => (
            <option key={count} value={count}>{count}</option>
          ))}
        </select>
      </label>

      {tier && (
        <div className="rounded-xl border border-green-200 bg-green-50 p-3">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-sm font-semibold text-black">{tier.label}</span>
            <span className="text-sm font-semibold text-black">
              {money(totalFor(tier, value.computers))}
              <span className="font-normal text-gray-600">/month</span>
            </span>
          </div>
          <p className="mt-0.5 text-xs text-gray-600">
            {computersText(value.computers)}
            {value.computers > 1 ? ` at ${money(tier.price)} each` : ""}
          </p>
          <p className="mt-1.5 text-xs text-gray-600">Includes: {tier.features.join(", ").toLowerCase()}.</p>
        </div>
      )}

      {custom && (
        <p className="text-xs text-gray-500">
          {custom.minComputers} or more computers? {custom.label} is priced individually —{" "}
          <a href="mailto:support@newvtech.com" className="font-semibold text-green-700 underline">contact us</a> for a quote.
        </p>
      )}
    </div>
  );
}
