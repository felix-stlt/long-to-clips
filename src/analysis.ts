import { z } from "zod";

const frame = z.number().int().min(0);

export const analysisSchema = z.object({
  version: z.literal(1),
  fps: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  duration_frames: z.number().int().positive(),
  segments: z
    .array(
      z.object({
        start_frame: frame,
        end_frame: frame,
        kind: z.enum(["clip", "black"]),
        zoom: z
          .object({
            from: z.number().positive(),
            to: z.number().positive(),
            easing: z.enum(["linear", "ease_in", "ease_out", "ease_in_out"]),
          })
          .nullable()
          .optional(),
      }),
    )
    .min(1),
  audio: z.object({
    file: z.string().nullable(),
    onsets: z.array(frame),
    silent_ranges: z.array(z.tuple([frame, frame])),
  }),
});

export type Analysis = z.infer<typeof analysisSchema>;
export type Segment = Analysis["segments"][number];
export type Easing = "linear" | "ease_in" | "ease_out" | "ease_in_out";

export class AnalyzeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnalyzeError";
  }
}
