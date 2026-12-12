// The order book, midpoint and local chart handlers share each worker envelope.
const parsedWorkerBodies = new WeakMap();
function parseWorkerBody(messageData) {
  const message = messageData?.data?.message?.body != null ? messageData.data.message : messageData?.message;
  const body = message?.body;
  if (typeof body !== "string") return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  const cached = parsedWorkerBodies.get(message);
  if (cached?.body === body) return cached.value;
  let value = null;
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed;
  } catch {}
  parsedWorkerBodies.set(message, { body, value });
  return value;
}
