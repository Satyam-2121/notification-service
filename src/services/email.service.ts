import nodemailer from "nodemailer";

const emailUser = process.env.EMAIL_USER?.trim();
const emailPassword = process.env.EMAIL_PASS;
if (!emailUser || !emailPassword?.trim()) {
  throw new Error("Set EMAIL_USER and EMAIL_PASS before starting the notification worker.");
}

const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: emailUser,
    pass: emailPassword,
  },
});

export async function sendEmail(
  to: string,
  subject: string,
  message: string
) {
  await transporter.sendMail({
    from: emailUser,
    to,
    subject,
    text: message,
  });
}