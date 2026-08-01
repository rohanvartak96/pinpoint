export const metadata = {
  title: 'Pinpoint JSX fixture',
  description: 'Entry point for verifying JSX-syntax injection',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <main className="shell">{children}</main>
      </body>
    </html>
  );
}
