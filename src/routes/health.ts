import { Router, type Request, type Response } from "express";

export const healthRouter = Router();

// Public health check endpoint (used by Railway / Render / uptime checks)
healthRouter.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({
    status: "ok",
    app: "whispr-server",
    timestamp: new Date().toISOString(),
  });
});
