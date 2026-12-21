import OrganizerCard from './OrganizerCard';

export default function OrganizersList({ organizers = [] }) {
  if (organizers.length === 0) {
    return <p className="text-slate-500">No organizers listed yet.</p>;
  }

  return (
    <section className="py-8">
      <h2 className="mb-4 text-2xl font-bold">Event Organizers</h2>
      <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {organizers.map((org) => (
          <OrganizerCard key={org.id} organizer={org} />
        ))}
      </div>
    </section>
  );
}