import FileBackupCard from "../../components/FileBackupCard";

export default function Backup() {
  return (
    <div className="min-h-screen bg-gray-50">
      <div className="mb-6">
        <h1 className="text-2xl sm:text-3xl font-bold text-gray-900">Backup</h1>
        <p className="text-md text-gray-700 mt-1">Keep a safe copy of the important files on your computer</p>
      </div>
      <div className="max-w-2xl">
        <FileBackupCard />
      </div>
    </div>
  );
}
