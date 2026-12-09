import { useState, type FormEvent } from "react";
import { createFileRoute, notFound, useNavigate, useRouter, type ErrorComponentProps } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  Bike,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Loader2,
  MapPin,
  Minus,
  Phone,
  Plus,
  ShoppingBag,
  Store,
  UtensilsCrossed,
} from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";
import { getPublicRestaurant, type PublicRestaurant } from "@/lib/restaurant.functions";
import { placeOrder } from "@/lib/orders";
import { supabase } from "@/integrations/supabase/client";
import { euro, ORDER_STATUS_LABEL, readableOn } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

export const Route = createFileRoute("/r/$slug")({
  staticData: { sitemap: false, importedDocument: { html: { lang: "de" } } },
  validateSearch: (search: Record<string, unknown>): { tisch?: string | number | undefined; bestellung?: string | undefined } => ({
    tisch:
      typeof search["tisch"] === "number" && Number.isFinite(search["tisch"])
        ? search["tisch"]
        : typeof search["tisch"] === "string"
          ? search["tisch"].slice(0, 20)
          : undefined,
    bestellung: typeof search["bestellung"] === "string" ? search["bestellung"].slice(0, 60) : undefined,
  }),
  loader: async ({ params }) => {
    const result = await getPublicRestaurant({ data: { slug: params.slug } });
    if (!result) throw notFound();
    return result;
  },
  head: ({ loaderData }) => {
    const name = loaderData?.restaurant.name;
    const title = name ? `${name} – Online bestellen` : "Online bestellen";
    const description = name
      ? `Speisekarte von ${name} ansehen und bequem am Tisch, zur Abholung oder als Lieferung bestellen.`
      : "Speisekarte ansehen und einfach online bestellen.";
    const image = loaderData?.restaurant.background_url;
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { property: "og:type", content: "website" },
        { name: "twitter:card", content: image ? "summary_large_image" : "summary" },
        ...(image ? [{ property: "og:image", content: image }, { name: "twitter:image", content: image }] : []),
        { name: "robots", content: "noindex, nofollow" },
      ],
    };
  },
  component: CustomerOrderPage,
  errorComponent: CustomerOrderError,
  notFoundComponent: CustomerRestaurantNotFound,
});

type OrderType = "table" | "pickup" | "delivery";
type MenuItem = { id: string; category_id: string; name: string; description: string | null; price: number; sold_out: boolean };
type CartLine = { item: MenuItem; quantity: number };

const orderStatusSchema = z.object({
  id: z.string().uuid(),
  order_number: z.coerce.number(),
  order_type: z.string(),
  status: z.string(),
  restaurant_slug: z.string(),
  total: z.coerce.number(),
  items: z.array(z.object({ name: z.string(), quantity: z.coerce.number(), unit_price: z.coerce.number() })),
});
type OrderStatus = z.infer<typeof orderStatusSchema>;

const ORDER_STEPS = [
  { key: "new", label: "Eingegangen" },
  { key: "accepted", label: "Angenommen" },
  { key: "preparing", label: "In Zubereitung" },
  { key: "ready", label: "Fertig" },
  { key: "completed", label: "Abgeschlossen"},
];

function CustomerOrderPage() {
  const data = Route.useLoaderData();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const restaurant = data.restaurant;
  const categories = data.categories;
  const items = data.items as MenuItem[];
  const orderId = search.bestellung || null;

  const [cart, setCart] = useState<Record<string, CartLine>>({});
  const [orderType, setOrderType] = useState<OrderType>(() =>
    search.tisch && restaurant.table_enabled
      ? "table"
      : restaurant.table_enabled
        ? "table"
        : restaurant.pickup_enabled
          ? "pickup"
          : "delivery",
  );
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  const [table, setTable] = useState(search.tisch === undefined ? "" : String(search.tisch));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const lines = Object.values(cart);
  const count = lines.reduce((sum, line) => sum + line.quantity, 0);
  const subtotal = lines.reduce((sum, line) => sum + Number(line.item.price) * line.quantity, 0);
  const deliveryFee = orderType === "delivery" ? Number(restaurant.delivery_fee) : 0;
  const total = subtotal + deliveryFee;
  const belowMinimum = orderType === "delivery" && subtotal < Number(restaurant.min_order);
  const noOrderType = !restaurant.table_enabled && !restaurant.pickup_enabled && !restaurant.delivery_enabled;

  const statusQuery = useQuery({
    queryKey: ["public-order-status", restaurant.slug, orderId],
    enabled: !!orderId,
    queryFn: async () => {
      const { data: raw, error } = await supabase.rpc("get_order_status", { _order_id: orderId! });
      if (error) throw error;
      const parsed = orderStatusSchema.safeParse(raw);
      if (!parsed.success || parsed.data.id !== orderId || parsed.data.restaurant_slug !== restaurant.slug) {
        throw new Error("Diese Bestellung wurde nicht gefunden.");
      }
      return parsed.data;
    },
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status && ["completed", "cancelled"].includes(status) ? false : 4000;
    },
    refetchIntervalInBackground: true,
    retry: 1,
  });

  function add(item: MenuItem) {
    setCart((current) => ({
      ...current,
      [item.id]: { item, quantity: Math.min(99, (current[item.id]?.quantity ?? 0) + 1) },
    }));
  }

  function changeQuantity(itemId: string, delta: number) {
    setCart((current) => {
      const line = current[itemId];
      if (!line) return current;
      const quantity = Math.min(99, line.quantity + delta);
      if (quantity <= 0) {
        const next = { ...current };
        delete next[itemId];
        return next;
      }
      return { ...current, [itemId]: { ...line, quantity } };
    });
  }

  async function submitOrder(event: FormEvent) {
    event.preventDefault();
    if (!count || busy || noOrderType) return;
    if ((orderType === "pickup" || orderType === "delivery") && !name.trim()) {
      toast.error("Bitte gib deinen Namen ein.");
      return;
    }
    if (orderType === "table" && !table.trim()) {
      toast.error("Bitte gib deine Tischnummer ein.");
      return;
    }
    if (orderType === "delivery" && (!phone.trim() || !address.trim())) {
      toast.error("Für die Lieferung benötigen wir Telefonnummer und Adresse.");
      return;
    }
    if (belowMinimum) {
      toast.error(`Mindestbestellwert für Lieferung: ${euro(Number(restaurant.min_order))}`);
      return;
    }

    setBusy(true);
    try {
      const id = await placeOrder({
        restaurantId: restaurant.id,
        type: orderType,
        name: name.trim(),
        phone: phone.trim(),
        address: address.trim(),
        table: orderType === "table" ? table.trim() : "",
        note: note.trim(),
        items: lines.map(({ item, quantity }) => ({ id: item.id, quantity })),
      });
      setCart({});
      await navigate({
        to: "/r/$slug",
        params: { slug: restaurant.slug },
        search: { tisch: search.tisch, bestellung: id },
        replace: true,
      });
      window.scrollTo({ top: 0, behavior: "smooth" });
      toast.success("Deine Bestellung wurde übermittelt.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Bestellung fehlgeschlagen. Bitte versuche es erneut.");
    } finally {
      setBusy(false);
    }
  }

  function showMenu() {
    void navigate({
      to: "/r/$slug",
      params: { slug: restaurant.slug },
      search: { tisch: search.tisch, bestellung: undefined },
    });
  }

  const brandStyle = {
    ["--brand" as string]: restaurant.primary_color,
    ["--brand-2" as string]: restaurant.accent_color,
    ["--brand-foreground" as string]: readableOn(restaurant.primary_color),
  };

  if (orderId) {
    return (
      <OrderStatusView
        restaurant={restaurant}
        query={statusQuery}
        onBack={showMenu}
        brandStyle={brandStyle}
      />
    );
  }

  return (
    <div className="customer-canvas min-h-screen" style={brandStyle}>
      <header className="relative isolate overflow-hidden bg-gradient-brand text-brand-foreground">
        {restaurant.background_url && (
          <img src={restaurant.background_url} alt="" className="absolute inset-0 -z-10 h-full w-full object-cover opacity-30" />
        )}
        <div className="absolute inset-0 -z-10 bg-gradient-to-t from-foreground/25 to-transparent" />
        <div className="mx-auto max-w-6xl px-5 py-10 sm:py-14">
          <div className="flex items-center gap-4 sm:gap-6">
            {restaurant.logo_url ? (
              <img
                src={restaurant.logo_url}
                alt={`Logo von ${restaurant.name}`}
                className="h-20 w-20 shrink-0 rounded-3xl border-2 border-current/20 bg-card object-cover shadow-pop sm:h-24 sm:w-24"
              />
            ) : (
              <span className="grid h-20 w-20 shrink-0 place-items-center rounded-3xl border-2 border-current/20 bg-card/20 font-display text-4xl font-black shadow-pop backdrop-blur sm:h-24 sm:w-24">
                {restaurant.name.slice(0, 1).toUpperCase()}
              </span>
            )}
            <div className="min-w-0">
              <p className="text-sm font-semibold opacity-80">Willkommen bei</p>
              <h1 className="break-words font-display text-4xl font-black tracking-tight sm:text-5xl">{restaurant.name}</h1>
              {restaurant.headline && <p className="mt-2 max-w-xl text-sm font-medium opacity-90 sm:text-base">{restaurant.headline}</p>}
            </div>
          </div>
          {restaurant.welcome_text && <p className="mt-6 max-w-2xl whitespace-pre-line text-sm leading-relaxed opacity-90">{restaurant.welcome_text}</p>}
        </div>
      </header>

      {categories.length > 1 && (
        <nav className="sticky top-0 z-20 border-b bg-card/95 shadow-sm backdrop-blur" aria-label="Kategorien">
          <div className="mx-auto flex max-w-6xl gap-2 overflow-x-auto px-4 py-3">
            {categories.map((category) => (
              <a key={category.id} href={`#kategorie-${category.id}`} className="shrink-0 rounded-full bg-brand-soft px-4 py-2 text-sm font-bold text-foreground transition hover:bg-brand-2-soft">
                {category.name}
              </a>
            ))}
          </div>
        </nav>
      )}

      <main className="mx-auto grid max-w-6xl items-start gap-8 px-4 py-8 pb-28 lg:grid-cols-[minmax(0,1fr)_370px] lg:pb-10">
        <div className="min-w-0">
          <div className="mb-7 flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="text-sm font-bold text-brand">Frisch für dich</p>
              <h2 className="mt-1 font-display text-3xl font-black tracking-tight">Speisekarte</h2>
            </div>
            <span className="rounded-full bg-card px-3 py-1.5 text-xs font-semibold shadow-sm">{items.length} Gerichte</span>
          </div>

          {categories.length === 0 ? (
            <div className="rounded-3xl border border-dashed bg-card/70 p-12 text-center">
              <UtensilsCrossed className="mx-auto h-10 w-10 text-muted-foreground" />
              <h3 className="mt-4 font-display text-xl font-bold">Die Speisekarte wird vorbereitet</h3>
              <p className="mt-2 text-sm text-muted-foreground">Schau in Kürze wieder vorbei.</p>
            </div>
          ) : (
            <div className="grid gap-9">
              {categories.map((category) => {
                const categoryItems = items.filter((item) => item.category_id === category.id);
                return (
                  <section key={category.id} id={`kategorie-${category.id}`} className="scroll-mt-24">
                    <h3 className="mb-4 flex items-center gap-2 font-display text-2xl font-black">
                      <span className="h-7 w-1.5 rounded-full bg-gradient-brand" />
                      {category.name}
                    </h3>
                    {categoryItems.length === 0 ? (
                      <p className="rounded-2xl border border-dashed bg-card/60 p-5 text-sm text-muted-foreground">Hier gibt es bald etwas Leckeres.</p>
                    ) : (
                      <div className="grid gap-3 sm:grid-cols-2">
                        {categoryItems.map((item) => {
                          const quantity = cart[item.id]?.quantity ?? 0;
                          return (
                            <article key={item.id} className={cn("flex min-h-36 items-stretch justify-between gap-3 rounded-3xl border bg-card p-5 shadow-card transition", item.sold_out && "opacity-60")}>
                              <div className="min-w-0 flex-1">
                                <h4 className="font-display text-lg font-extrabold">{item.name}</h4>
                                {item.description && <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{item.description}</p>}
                                <p className="mt-3 font-display text-xl font-black text-brand">{euro(item.price)}</p>
                                {item.sold_out && <span className="mt-1 inline-block text-xs font-bold text-destructive">Heute ausverkauft</span>}
                              </div>
                              <div className="flex flex-col items-end justify-end gap-2">
                                {quantity > 0 && <span className="rounded-full bg-brand-2-soft px-2.5 py-1 text-xs font-black">{quantity} im Korb</span>}
                                <Button size="icon" variant="brand" className="h-11 w-11 rounded-2xl" aria-label={`${item.name} hinzufügen`} disabled={item.sold_out} onClick={() => add(item)}>
                                  <Plus className="h-5 w-5" />
                                </Button>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          )}
        </div>

        <aside id="warenkorb" className="scroll-mt-24 rounded-3xl border bg-card p-5 shadow-pop lg:sticky lg:top-20">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-2xl font-black">Dein Warenkorb</h2>
            <span className="grid h-10 w-10 place-items-center rounded-xl bg-brand-soft text-brand"><ShoppingBag className="h-5 w-5" /></span>
          </div>
          {lines.length === 0 ? (
            <div className="py-9 text-center">
              <ShoppingBag className="mx-auto h-8 w-8 text-muted-foreground/50" />
              <p className="mt-3 text-sm text-muted-foreground">Wähle links etwas Leckeres aus.</p>
            </div>
          ) : (
            <ul className="mt-5 grid gap-4">
              {lines.map(({ item, quantity }) => (
                <li key={item.id} className="flex items-center gap-2 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold">{item.name}</p>
                    <p className="mt-0.5 text-muted-foreground">{euro(Number(item.price) * quantity)}</p>
                  </div>
                  <div className="flex items-center gap-1 rounded-xl bg-muted p-1">
                    <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`${item.name}: Menge verringern`} onClick={() => changeQuantity(item.id, -1)}><Minus /></Button>
                    <span className="w-6 text-center font-bold" aria-label={`${quantity} Stück`}>{quantity}</span>
                    <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`${item.name}: Menge erhöhen`} onClick={() => changeQuantity(item.id, 1)} disabled={quantity >= 99}><Plus /></Button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <div className="mt-5 grid gap-1.5 border-t pt-4 text-sm">
            <div className="flex justify-between"><span className="text-muted-foreground">Zwischensumme</span><span>{euro(subtotal)}</span></div>
            {orderType === "delivery" && <div className="flex justify-between"><span className="text-muted-foreground">Liefergebühr</span><span>{euro(deliveryFee)}</span></div>}
            <div className="mt-2 flex justify-between font-display text-2xl font-black"><span>Gesamt</span><span>{euro(total)}</span></div>
          </div>

          <form onSubmit={submitOrder} className="mt-5 grid gap-4 border-t pt-5">
            <div>
              <Label>Wie möchtest du bestellen?</Label>
              <div className="mt-2 grid grid-cols-3 gap-2">
                {restaurant.table_enabled && <OrderTypeButton active={orderType === "table"} onClick={() => setOrderType("table")} icon={UtensilsCrossed} label="Am Tisch" />}
                {restaurant.pickup_enabled && <OrderTypeButton active={orderType === "pickup"} onClick={() => setOrderType("pickup")} icon={ShoppingBag} label="Abholung" />}
                {restaurant.delivery_enabled && <OrderTypeButton active={orderType === "delivery"} onClick={() => setOrderType("delivery")} icon={Bike} label="Lieferung" />}
              </div>
              {noOrderType && <p className="mt-2 rounded-xl bg-warning/20 p-3 text-sm">Online-Bestellungen sind gerade nicht möglich.</p>}
            </div>
            {orderType === "table" && restaurant.table_enabled && (
              <div className="grid gap-1.5">
                <Label htmlFor="table">Tischnummer</Label>
                <Input id="table" value={table} onChange={(event) => setTable(event.target.value)} maxLength={20} required placeholder="z. B. 7" />
                {search.tisch && <p className="text-xs text-muted-foreground">Vom QR-Code deines Tisches übernommen.</p>}
              </div>
            )}
            {(orderType === "pickup" || orderType === "delivery") && (
              <div className="grid gap-1.5">
                <Label htmlFor="customer-name">Dein Name</Label>
                <Input id="customer-name" autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required />
              </div>
            )}
            {orderType === "delivery" && restaurant.delivery_enabled && (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="phone">Telefonnummer</Label>
                  <Input id="phone" autoComplete="tel" value={phone} onChange={(event) => setPhone(event.target.value)} maxLength={40} type="tel" required />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="address">Lieferadresse</Label>
                  <Textarea id="address" autoComplete="street-address" value={address} onChange={(event) => setAddress(event.target.value)} maxLength={200} required rows={2} />
                </div>
                <p className={cn("text-xs", belowMinimum && count > 0 ? "font-semibold text-destructive" : "text-muted-foreground")}>
                  Mindestbestellwert ohne Liefergebühr: {euro(Number(restaurant.min_order))}
                </p>
              </>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor="note">Hinweis an die Küche (optional)</Label>
              <Textarea id="note" value={note} onChange={(event) => setNote(event.target.value)} maxLength={300} rows={2} placeholder="Allergien oder besondere Wünsche" />
            </div>
            <Button type="submit" variant="brand" size="xl" disabled={busy || count === 0 || belowMinimum || noOrderType} className="w-full">
              {busy ? <Loader2 className="animate-spin" /> : <CheckCircle2 />}
              {busy ? "Wird gesendet …" : `Jetzt bestellen · ${euro(total)}`}
            </Button>
            <p className="text-center text-xs text-muted-foreground">Bezahlung direkt beim Restaurant.</p>
          </form>
        </aside>
      </main>

      {count > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t bg-card/95 p-3 shadow-pop backdrop-blur lg:hidden">
          <Button variant="brand" size="lg" className="mx-auto flex w-full max-w-lg justify-between px-5" onClick={() => document.getElementById("warenkorb")?.scrollIntoView({ behavior: "smooth", block: "start" })}>
            <span className="flex items-center gap-2"><ShoppingBag /> {count} {count === 1 ? "Artikel" : "Artikel"}</span>
            <span className="flex items-center gap-1">Warenkorb · {euro(total)} <ChevronRight /></span>
          </Button>
        </div>
      )}

      <footer className="border-t bg-card/70 px-5 py-8 text-center text-sm text-muted-foreground lg:py-6">
        <p className="font-display text-lg font-bold text-foreground">{restaurant.name}</p>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-x-5 gap-y-1">
          {restaurant.address && <span className="inline-flex items-center gap-1.5"><MapPin className="h-4 w-4" />{restaurant.address}</span>}
          {restaurant.phone && <a className="inline-flex items-center gap-1.5 hover:text-foreground" href={`tel:${restaurant.phone}`}><Phone className="h-4 w-4" />{restaurant.phone}</a>}
        </div>
        {restaurant.opening_hours && <p className="mt-3 whitespace-pre-line text-xs">{restaurant.opening_hours}</p>}
      </footer>
    </div>
  );
}

function OrderTypeButton({ active, onClick, icon: Icon, label }: { active: boolean; onClick: () => void; icon: typeof Bike; label: string }) {
  return (
    <button type="button" aria-pressed={active} onClick={onClick} className={cn("rounded-xl border-2 px-2 py-3 text-xs font-bold transition", active ? "border-brand bg-brand-soft text-foreground" : "border-border bg-background text-muted-foreground hover:border-brand/40")}>
      <Icon className={cn("mx-auto mb-1.5 h-5 w-5", active && "text-brand")} />
      {label}
    </button>
  );
}

function OrderStatusView({
  restaurant,
  query,
  onBack,
  brandStyle,
}: {
  restaurant: PublicRestaurant["restaurant"];
  query: { data: OrderStatus | undefined; isPending: boolean; isError: boolean; error: Error | null; refetch: () => unknown };
  onBack: () => void;
  brandStyle: Record<string, string>;
}) {
  const order = query.data;
  const status = order?.status ?? "new";
  const currentStep = ORDER_STEPS.findIndex((step) => step.key === status);
  const readyLabel = order?.order_type === "delivery" ? "Bereit zur Lieferung" : order?.order_type === "pickup" ? "Bereit zur Abholung" : "Fertig zum Servieren";

  return (
    <main className="customer-canvas min-h-screen px-4 py-8 sm:py-12" style={brandStyle}>
      <div className="mx-auto max-w-xl">
        <div className="mb-5 flex items-center justify-center gap-3">
          {restaurant.logo_url ? (
            <img src={restaurant.logo_url} alt={`Logo von ${restaurant.name}`} className="h-12 w-12 rounded-2xl object-cover shadow-card" />
          ) : (
            <span className="grid h-12 w-12 place-items-center rounded-2xl bg-gradient-brand font-display text-xl font-black text-brand-foreground shadow-card">{restaurant.name.slice(0, 1).toUpperCase()}</span>
          )}
          <span className="font-display text-xl font-black">{restaurant.name}</span>
        </div>

        <div className="overflow-hidden rounded-3xl border bg-card shadow-pop">
          <div className="h-2 bg-gradient-brand" />
          <div className="p-6 sm:p-9">
            {query.isPending ? (
              <div className="grid min-h-72 place-items-center text-center">
                <div><Loader2 className="mx-auto h-8 w-8 animate-spin text-brand" /><p className="mt-4 font-semibold">Bestellstatus wird geladen …</p></div>
              </div>
            ) : query.isError || !order ? (
              <div className="py-10 text-center" role="alert">
                <Store className="mx-auto h-10 w-10 text-muted-foreground" />
                <h1 className="mt-4 font-display text-2xl font-black">Bestellung nicht gefunden</h1>
                <p className="mt-2 text-sm text-muted-foreground">Prüfe den Link oder frage im Restaurant nach deinem Bestellstatus.</p>
                <Button variant="brand" className="mt-6" onClick={() => void query.refetch()}>Erneut versuchen</Button>
              </div>
            ) : (
              <>
                <div className="text-center">
                  <div className="mx-auto grid h-16 w-16 place-items-center rounded-2xl bg-brand-soft text-brand">
                    {status === "cancelled" ? <Store className="h-9 w-9" /> : <CheckCircle2 className="h-9 w-9" />}
                  </div>
                  <p className="mt-5 text-sm font-bold text-brand">Bestellung #{order.order_number}</p>
                  <h1 className="mt-1 font-display text-3xl font-black tracking-tight">
                    {status === "cancelled" ? "Bestellung storniert" : status === "completed" ? "Guten Appetit!" : status === "ready" ? readyLabel : "Wir kümmern uns darum!"}
                  </h1>
                  <p className="mt-2 text-sm text-muted-foreground">
                    {status === "cancelled" ? "Bitte wende dich direkt an das Restaurant." : "Hier siehst du jederzeit den aktuellen Stand."}
                  </p>
                </div>

                <div className="mt-8 rounded-2xl bg-muted/70 p-5" aria-live="polite">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-semibold">Aktueller Status</span>
                    <span className={cn("rounded-full px-3 py-1 text-sm font-bold", status === "cancelled" ? "bg-destructive/15 text-destructive" : "bg-brand-soft text-foreground")}>
                      {ORDER_STATUS_LABEL[status] ?? "Eingegangen"}
                    </span>
                  </div>
                  {status !== "cancelled" && (
                    <ol className="mt-6 grid gap-0">
                      {ORDER_STEPS.map((step, index) => {
                        const done = currentStep >= index;
                        const current = currentStep === index;
                        return (
                          <li key={step.key} className="relative flex min-h-12 items-start gap-3 text-sm">
                            {index < ORDER_STEPS.length - 1 && <span className={cn("absolute left-[13px] top-7 h-full w-0.5", currentStep > index ? "bg-brand" : "bg-border")} />}
                            <span className={cn("relative z-10 grid h-7 w-7 shrink-0 place-items-center rounded-full border-2", done ? "border-brand bg-brand text-brand-foreground" : "border-border bg-card text-muted-foreground", current && "ring-4 ring-brand/15")}>
                              {done ? <Check className="h-4 w-4" /> : <span className="text-xs">{index + 1}</span>}
                            </span>
                            <span className={cn("pt-1", done ? "font-bold" : "text-muted-foreground")}>{step.key === "ready" ? readyLabel : step.label}</span>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </div>

                <div className="mt-7 border-t pt-5">
                  <h2 className="font-display text-lg font-extrabold">Deine Bestellung</h2>
                  <div className="mt-3 grid gap-2">
                    {order.items.map((item, index) => (
                      <div key={`${item.name}-${index}`} className="flex justify-between gap-3 text-sm">
                        <span><b>{item.quantity}×</b> {item.name}</span>
                        <span>{euro(item.unit_price * item.quantity)}</span>
                      </div>
                    ))}
                  </div>
                  <div className="mt-4 flex justify-between border-t pt-4 font-display text-xl font-black"><span>Gesamt</span><span>{euro(order.total)}</span></div>
                </div>
              </>
            )}

            {!query.isPending && !query.isError && order && !["completed", "cancelled"].includes(status) && (
              <p className="mt-6 flex items-center justify-center gap-2 text-center text-xs text-muted-foreground"><Clock3 className="h-4 w-4" /> Aktualisiert sich automatisch alle paar Sekunden.</p>
            )}
            <Button className="mt-7 w-full" variant="outline" onClick={onBack}>Zurück zur Speisekarte</Button>
          </div>
        </div>
      </div>
    </main>
  );
}

function CustomerRestaurantNotFound() {
  return (
    <main className="grid min-h-screen place-items-center bg-background px-5">
      <div className="max-w-md text-center">
        <Store className="mx-auto h-10 w-10 text-muted-foreground" />
        <h1 className="mt-4 font-display text-2xl font-black">Restaurant nicht gefunden</h1>
        <p className="mt-2 text-muted-foreground">Dieser Bestell-Link ist nicht gültig oder das Restaurant ist nicht mehr verfügbar.</p>
      </div>
    </main>
  );
}

function CustomerOrderError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  return (
    <main className="grid min-h-screen place-items-center bg-background px-5">
      <div className="max-w-md text-center" role="alert">
        <Store className="mx-auto h-10 w-10 text-muted-foreground" />
        <h1 className="mt-4 font-display text-2xl font-black">Bestellseite nicht erreichbar</h1>
        <p className="mt-2 text-muted-foreground">{error instanceof Error ? error.message : "Bitte versuche es in einem Moment erneut."}</p>
        <Button variant="brand" className="mt-6" onClick={() => { void router.invalidate(); reset(); }}>Erneut laden</Button>
      </div>
    </main>
  );
}
