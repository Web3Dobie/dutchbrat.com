import Link from 'next/link'
import type { Metadata } from 'next'

export const metadata: Metadata = {
    title: "Privacy Notice | Hunter's Hounds",
    description: "What Hunter's Hounds keeps about clients and their dogs, why, for how long, and how to ask about it.",
    alternates: { canonical: 'https://hunters-hounds.london/privacy' },
}

const CONTACT = 'bookings@hunters-hounds.london'

function Section({ title, children }: { title: string; children: React.ReactNode }) {
    return (
        <section className="mb-10">
            <h2 className="text-2xl font-semibold text-blue-300 mb-3">{title}</h2>
            <div className="space-y-3 text-gray-300 leading-relaxed">{children}</div>
        </section>
    )
}

/**
 * The statements here describe what the site and the business actually do.
 * If any of that changes (a new outside service, a different retention period,
 * analytics switched back on) this page must change with it.
 */
export default function PrivacyPage() {
    return (
        <div className="min-h-screen bg-gradient-to-br from-gray-900 via-gray-800 to-gray-900 text-white">
            <div className="container mx-auto px-4 py-16 max-w-3xl">
                <h1 className="text-4xl md:text-5xl font-bold mb-3">Privacy Notice</h1>
                <p className="text-gray-400 mb-10">Last updated 13 December 2026</p>

                <Section title="Who is responsible">
                    <p>
                        Ernesto Becker, for Hunter&apos;s Hounds, a dog walking and dog sitting service in Highbury
                        and Islington, London. For anything about your information, write to{' '}
                        <a className="text-blue-400 underline" href={`mailto:${CONTACT}`}>{CONTACT}</a>.
                    </p>
                </Section>

                <Section title="What I keep">
                    <ul className="list-disc pl-6 space-y-2">
                        <li>Your name, phone number, email address and home address, and the same for a partner if you add one.</li>
                        <li>Your dog&apos;s name, breed, age or birthday and photo, and anything you tell me about their health, behaviour, vet and insurance.</li>
                        <li>Your bookings, the notes I write after a walk or a sitting, and what was charged and paid.</li>
                        <li>The name on a bank transfer, so that a payment can be matched to your account. I never see or store card or bank account details.</li>
                        <li>Photos and videos I take of your dog while they are with me.</li>
                        <li>Emails and messages you send me, and reviews you choose to leave.</li>
                    </ul>
                </Section>

                <Section title="Why I keep it">
                    <ul className="list-disc pl-6 space-y-2">
                        <li><strong>To provide the service you booked:</strong> collecting your dog from the right address, looking after them safely, reaching you or your vet if something happens, sending confirmations, reminders and invoices.</li>
                        <li><strong>Because the law requires it:</strong> business records.</li>
                        <li><strong>With your consent:</strong> the newsletter, and sharing photos or videos of your dog publicly. You can change your mind at any time, in your account or by writing to me.</li>
                        <li><strong>To run and protect the website:</strong> counting visits, and keeping security records that help stop misuse.</li>
                    </ul>
                </Section>

                <Section title="Who else handles it">
                    <p>I do not sell your information or pass it to anyone for advertising. These companies handle it on my behalf so the service can run:</p>
                    <ul className="list-disc pl-6 space-y-2">
                        <li>Hetzner, which hosts the website and its database in Finland.</li>
                        <li>Cloudflare, which protects the website and carries its traffic.</li>
                        <li>Resend, which delivers the emails the website sends.</li>
                        <li>Google, whose calendar holds my diary of bookings.</li>
                        <li>Telegram, through which the website tells me about new bookings and payments.</li>
                    </ul>
                    <p>
                        Some of these companies are based in, or use computers in, countries outside the United Kingdom,
                        including the United States. They work under their own data protection terms.
                    </p>
                    <p>Backup copies are kept on equipment at my home in London.</p>
                </Section>

                <Section title="How long I keep it">
                    <ul className="list-disc pl-6 space-y-2">
                        <li>Your account, your dog&apos;s details, bookings, invoices, photos and videos: for six years after your last booking, then deleted.</li>
                        <li>Detailed records of visits to the website: 30 days. After that only daily totals remain, which say nothing about any one person.</li>
                    </ul>
                    <p>You can ask me to delete something sooner. I will, unless I have to keep it as a business record, for example an invoice.</p>
                </Section>

                <Section title="Cookies and visit counting">
                    <p>
                        The website sets one cookie, and only when you log in: it keeps you logged in to your account.
                        There are no advertising cookies and no analytics cookies.
                    </p>
                    <p>
                        I count visits to the website myself, without cookies. Each visit is recorded with the page, the
                        country, the kind of device and a code that changes every day and cannot be turned back into
                        your internet address. If you are logged in, the visit is linked to your account for 30 days.
                    </p>
                    <p>
                        Videos shown from YouTube and links to Instagram take you to those services, which have their
                        own policies.
                    </p>
                </Section>

                <Section title="The newsletter">
                    <p>
                        If you receive the newsletter, I can see whether it was opened and which links were followed.
                        Every newsletter has an unsubscribe link, and you can also switch it off in your account.
                    </p>
                </Section>

                <Section title="Your rights">
                    <p>
                        You can ask for a copy of what I hold about you, ask me to correct it or delete it, object to
                        how I use it, or withdraw a consent you gave. Write to{' '}
                        <a className="text-blue-400 underline" href={`mailto:${CONTACT}`}>{CONTACT}</a> and I will
                        answer within a month.
                    </p>
                    <p>
                        If you are unhappy with my answer you can complain to the Information Commissioner&apos;s
                        Office at{' '}
                        <a className="text-blue-400 underline" href="https://ico.org.uk/make-a-complaint/" rel="noopener noreferrer">ico.org.uk</a>.
                    </p>
                </Section>

                <p className="text-gray-400">
                    <Link className="text-blue-400 underline" href="/">Back to Hunter&apos;s Hounds</Link>
                </p>
            </div>
        </div>
    )
}
