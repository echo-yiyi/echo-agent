/** 通用场景的界面块夹具（设计 §2：不出现任何产品的业务词）。 */
export const FIXTURES: Readonly<Record<string, string>> = {
  recipe: `const [n, setN] = useState(2)
const flour = Math.round(n * 62.5)

<Stack gap="m">
  <Slider label="People" value={n} min={1} max={8} onChange={setN} />
  <Text>Flour {flour} g · Eggs {n} · Milk {n * 60} ml</Text>
  <Button onPress={() => ui.send(\`Make a shopping list for \${n} people\`)}>Shopping list</Button>
</Stack>`,

  converter: `const [km, setKm] = useState("10")
const miles = Number(km) * 0.621371
const valid = km.trim() !== "" && !Number.isNaN(Number(km))

<Stack gap="s">
  <Input label="Kilometres" value={km} placeholder="e.g. 42.195" onChange={setKm} />
  {valid
    ? <Text variant="title">{format.number(miles, { digits: 2 })} miles</Text>
    : <Text tone="negative">Enter a number</Text>}
</Stack>`,

  flights: `const flights = [
  { id: "a", carrier: "North Air", depart: "08:10", price: 412, stops: 0 },
  { id: "b", carrier: "Blue Jet", depart: "11:45", price: 318, stops: 1 },
  { id: "c", carrier: "Coastal", depart: "17:20", price: 365, stops: 0 },
]
const [direct, setDirect] = useState(false)
const [sort, setSort] = useState("price")
const shown = useMemo(() => flights
  .filter(f => !direct || f.stops === 0)
  .sort((a, b) => sort === "price" ? a.price - b.price : a.depart.localeCompare(b.depart)), [direct, sort])

function Row({ f }) {
  return (
    <Stack direction="row" gap="m" align="center">
      <Text>{f.carrier}</Text>
      <Text tone="muted">{f.depart}</Text>
      <Text>{format.currency(f.price, "USD")}</Text>
      <Button variant="secondary" onPress={() => ui.note({ picked: f.id })}>Pick</Button>
    </Stack>
  )
}

<Stack gap="m">
  <Stack direction="row" gap="m">
    <Toggle label="Direct only" value={direct} onChange={setDirect} />
    <Select label="Sort" value={sort} options={[{ value: "price", label: "Price" }, { value: "time", label: "Departure" }]} onChange={setSort} />
  </Stack>
  {shown.map(f => <Row key={f.id} f={f} />)}
  <Divider />
  <Text variant="caption">{shown.length} of {flights.length} flights</Text>
</Stack>`,

  chart: `const data = [
  { label: "Mon", value: 6.2 },
  { label: "Tue", value: 7.8 },
  { label: "Wed", value: 5.1 },
]
const total = data.reduce((s, d) => s + d.value, 0)

<>
  <Chart kind="bar" data={data} unit="h" />
  <Table columns={[{ key: "label", label: "Day" }, { key: "value", label: "Hours" }]} rows={data} />
  <Text tone="muted">Total {format.number(total, { digits: 1 })} h</Text>
</>`,
};
