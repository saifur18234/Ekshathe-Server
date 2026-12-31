import express from "express";
import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";
import cors from "cors";
import { createRemoteJWKSet, jwtVerify } from "jose";

const app = express();

// Baseline security headers (native, no dependency). Registered first so
// every response — including CORS preflights and error responses — carries
// them, without altering CORS, auth, or route behavior. No CSP/HSTS here:
// this JSON API sets no browser documents, and HSTS is terminated at the
// hosting edge (Vercel).
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-XSS-Protection", "0");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  next();
});

app.use(cors({ origin: process.env.CLIENT_URL, credentials: true }));
app.use(express.json());

// Liveness probe: registered before the MongoDB-connect middleware below so
// it reflects process health independently of database reachability.
app.get("/health", (req, res) => res.json({ ok: true }));

const port = process.env.PORT || 8000;

const client = new MongoClient(process.env.MONGODB_URI);
let eventCollection;
let joinCollection;
let subscriberCollection;

// ---------------- database connection ----------------
async function connectToMongoDB() {
  try {
    if (!eventCollection) {
      await client.connect();
      console.log("You successfully connected to MongoDB!");
      const db = client.db(process.env.DB_NAME || "ekshathe");
      eventCollection = db.collection("events");
      joinCollection = db.collection("joins");
      await joinCollection.createIndex(
        { eventId: 1, userEmail: 1 },
        { unique: true },
      );
      await eventCollection.createIndex({ eventDate: 1 });
      subscriberCollection = db.collection("newsletter_subscribers");
      await subscriberCollection.createIndex({ email: 1 }, { unique: true });
    }
  } catch (err) {
    console.error("MongoDB Connection Error:", err?.name || "Error");
    throw err;
  }
}

// make sure the database is connected before every request
app.use(async (req, res, next) => {
  try {
    await connectToMongoDB();
    next();
  } catch (error) {
    res.status(500).json({ message: "Database connection failed" });
  }
});

// ---------------- jwt middleware ----------------
// Better Auth publishes its public keys at CLIENT_URL/api/auth/jwks
const JWKS = createRemoteJWKSet(
  new URL(`${process.env.CLIENT_URL}/api/auth/jwks`),
);

const verifyToken = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ message: "Please log in to continue." });
  }

  try {
    const { payload } = await jwtVerify(token, JWKS, {
      issuer: process.env.CLIENT_URL,
      audience: process.env.CLIENT_URL,
    });
    req.user = {
      id: payload.id || payload.sub,
      email: payload.email,
      name: payload.name,
    };
    if (!req.user.email) throw new Error("No email in token");
    next();
  } catch (error) {
    return res
      .status(401)
      .json({ message: "Your session has expired. Please log in again." });
  }
};

// ---------------- helpers ----------------
const EVENT_TYPES = [
  "Cleanup",
  "Plantation",
  "Donation",
  "Food Drive",
  "Blood Donation",
  "Health Camp",
  "Education",
  "Winter Drive",
];

// Event dates are date-only YYYY-MM-DD strings in Asia/Dhaka business time.
// (formatToParts avoids locale-specific ordering/separator assumptions.)
const todayString = () => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
};

function validateEvent(body) {
  const { title, description, eventType, thumbnail, location, eventDate } =
    body || {};
  if (typeof title !== "string" || title.trim().length < 5)
    return "Title must be at least 5 characters.";
  if (title.length > 120) return "Title is too long.";
  if (typeof description !== "string" || description.trim().length < 20)
    return "Description must be at least 20 characters.";
  if (description.length > 2000) return "Description is too long.";
  if (!EVENT_TYPES.includes(eventType))
    return "Please choose a valid event type.";
  if (typeof thumbnail !== "string" || thumbnail.length > 2048)
    return "Thumbnail must be a valid image link starting with https://.";
  try {
    const u = new URL(thumbnail);
    if (!["http:", "https:"].includes(u.protocol)) throw new Error();
  } catch {
    return "Thumbnail must be a valid image link starting with https://.";
  }
  if (typeof location !== "string" || location.trim().length < 3)
    return "Please enter the event location.";
  if (location.length > 200) return "Location is too long.";
  if (typeof eventDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(eventDate))
    return "Please choose an event date.";
  if (eventDate < todayString())
    return "Event date must be today or in the future.";
  const [y, m, d] = eventDate.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d)
    return "Please choose a valid event date.";
  return null;
}

const pickEventFields = (b) => ({
  title: b.title.trim(),
  description: b.description.trim(),
  eventType: b.eventType,
  thumbnail: b.thumbnail.trim(),
  location: b.location.trim(),
  eventDate: b.eventDate,
});

const invalidId = (res) =>
  res.status(400).json({ message: "That event link is not valid." });

// Express 4 does not forward rejected promises from async handlers to the
// error middleware, so every async route handler is wrapped with this.
const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// ---------------- routes ----------------
app.get("/", (req, res) => {
  res.send("Ekshathe API is running.");
});

// public: upcoming events only, nearest date first. ?limit=6&search=&type=
app.get("/events", asyncHandler(async (req, res) => {
  const { search = "", type = "" } = req.query;
  const rawLimit = parseInt(req.query.limit, 10);
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 50;
  const filter = { eventDate: { $gte: todayString() } };
  if (type && type !== "all") filter.eventType = type;
  if (search) {
    const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ title: rx }, { location: rx }];
  }
  const events = await eventCollection
    .find(filter)
    .sort({ eventDate: 1 })
    .limit(limit)
    .toArray();
  res.json({ events });
}));

// public: single event
app.get("/events/:id", asyncHandler(async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return invalidId(res);
  const event = await eventCollection.findOne({
    _id: new ObjectId(req.params.id),
  });
  if (!event)
    return res.status(404).json({ message: "This event could not be found." });
  res.json({ event });
}));

// private: create
app.post("/events", verifyToken, asyncHandler(async (req, res) => {
  const error = validateEvent(req.body);
  if (error) return res.status(400).json({ message: error });
  const result = await eventCollection.insertOne({
    ...pickEventFields(req.body),
    creatorEmail: req.user.email,
    creatorName: req.user.name,
    joinedCount: 0,
    createdAt: new Date(),
  });
  res.status(201).json({ insertedId: result.insertedId });
}));

// private: events created by me
app.get("/my-events", verifyToken, asyncHandler(async (req, res) => {
  const events = await eventCollection
    .find({ creatorEmail: req.user.email })
    .sort({ eventDate: 1 })
    .toArray();
  res.json({ events });
}));

// private: update (owner only)
app.put("/events/:id", verifyToken, asyncHandler(async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return invalidId(res);
  const error = validateEvent(req.body);
  if (error) return res.status(400).json({ message: error });
  const _id = new ObjectId(req.params.id);
  const event = await eventCollection.findOne({ _id });
  if (!event)
    return res.status(404).json({ message: "This event could not be found." });
  if (event.creatorEmail !== req.user.email)
    return res
      .status(403)
      .json({ message: "You can only edit events you created." });
  await eventCollection.updateOne(
    { _id },
    { $set: { ...pickEventFields(req.body), updatedAt: new Date() } },
  );
  res.json({ message: "Event updated." });
}));

// private: delete (owner only)
app.delete("/events/:id", verifyToken, asyncHandler(async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return invalidId(res);
  const _id = new ObjectId(req.params.id);
  const event = await eventCollection.findOne({ _id });
  if (!event)
    return res.status(404).json({ message: "This event could not be found." });
  if (event.creatorEmail !== req.user.email)
    return res
      .status(403)
      .json({ message: "You can only delete events you created." });
  await eventCollection.deleteOne({ _id });
  await joinCollection.deleteMany({ eventId: _id });
  res.json({ message: "Event deleted." });
}));

// private: join an event
app.post("/events/:id/join", verifyToken, asyncHandler(async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return invalidId(res);
  const eventId = new ObjectId(req.params.id);
  const event = await eventCollection.findOne({ _id: eventId });
  if (!event)
    return res.status(404).json({ message: "This event could not be found." });
  if (event.eventDate < todayString())
    return res
      .status(400)
      .json({ message: "This event has already taken place." });
  if (event.creatorEmail === req.user.email)
    return res
      .status(400)
      .json({ message: "You are the organiser of this event." });

  try {
    await joinCollection.insertOne({
      eventId,
      eventTitle: event.title,
      userEmail: req.user.email,
      userName: req.user.name,
      joinedAt: new Date(),
    });
  } catch (err) {
    if (err.code === 11000)
      return res
        .status(409)
        .json({ message: "You have already joined this event." });
    throw err;
  }
  await eventCollection.updateOne({ _id: eventId }, { $inc: { joinedCount: 1 } });
  res.status(201).json({ message: "You joined this event." });
}));

// private: leave an event I joined
app.delete("/events/:id/join", verifyToken, asyncHandler(async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return invalidId(res);
  const eventId = new ObjectId(req.params.id);
  const result = await joinCollection.deleteOne({
    eventId,
    userEmail: req.user.email,
  });
  if (result.deletedCount === 0)
    return res.status(404).json({ message: "You have not joined this event." });
  await eventCollection.updateOne(
    { _id: eventId, joinedCount: { $gt: 0 } },
    { $inc: { joinedCount: -1 } },
  );
  res.json({ message: "You left this event." });
}));

// private: have I joined this event?
app.get("/events/:id/joined", verifyToken, asyncHandler(async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.json({ joined: false });
  const doc = await joinCollection.findOne({
    eventId: new ObjectId(req.params.id),
    userEmail: req.user.email,
  });
  res.json({ joined: Boolean(doc) });
}));

// private: events I joined, sorted by event date
app.get("/joined", verifyToken, asyncHandler(async (req, res) => {
  const rows = await joinCollection
    .aggregate([
      { $match: { userEmail: req.user.email } },
      {
        $lookup: {
          from: "events",
          localField: "eventId",
          foreignField: "_id",
          as: "event",
        },
      },
      { $unwind: "$event" },
      { $sort: { "event.eventDate": 1 } },
      { $project: { _id: 0, joinedAt: 1, event: 1 } },
    ])
    .toArray();
  res.json({ events: rows.map((r) => ({ ...r.event, joinedAt: r.joinedAt })) });
}));

// public: newsletter subscription (no authentication; no public listing)
app.post("/newsletter/subscribe", asyncHandler(async (req, res) => {
  const rawEmail = req.body?.email;
  const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
  if (
    !email ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    return res.status(400).json({ message: "Please enter a valid email address." });
  }
  try {
    await subscriberCollection.insertOne({ email, subscribedAt: new Date() });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ message: "This email is already subscribed." });
    }
    throw err;
  }
  res.status(201).json({ message: "Subscribed successfully." });
}));

// ---------------- error handler ----------------
app.use((err, req, res, next) => {
  console.error("Request failed:", err?.name || "Error");
  res
    .status(500)
    .json({ message: "Something went wrong on our side. Please try again." });
});

// ---------------- Vercel ----------------
// listen locally only; on Vercel the exported app handles requests.
// Locally, fail fast (non-zero exit) if the database is unreachable instead
// of serving from a partially initialised state.
if (process.env.NODE_ENV !== "production") {
  connectToMongoDB()
    .then(() =>
      app.listen(port, () => {
        console.log(`Ekshathe API listening on port ${port}`);
      }),
    )
    .catch((err) => {
      console.error(
        "Failed to connect to the database; server is shutting down:",
        err?.name || "Error",
      );
      process.exit(1);
    });
}

export default app;
