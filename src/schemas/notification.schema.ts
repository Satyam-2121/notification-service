import { z } from "zod";

export const NotificationSchema = z.object({
  type: z.enum(["email"]),
  to: z.string().email(),
  subject: z.string()
    .refine((value) => value.trim().length > 0, {
      message: "Subject is required",
    })
    .refine((value) => !/[\x00-\x1f\x7f]/.test(value), {
      message: "Subject must be a single line without control characters",
    }),
  message: z.string().refine((value) => value.trim().length > 0, {
    message: "Message is required",
  }),
});

export type NotificationInput =
  z.infer<typeof NotificationSchema>;
