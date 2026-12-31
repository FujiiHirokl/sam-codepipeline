export interface User {
  id: string;
  name: string;
}

// サンプルデータ（実際は DynamoDB などから取得する）
const users: User[] = [
  { id: '1', name: 'Alice' },
  { id: '2', name: 'Bob' },
];

export async function listUsers(): Promise<User[]> {
  return users;
}

export async function findUser(id: string): Promise<User | undefined> {
  return users.find((u) => u.id === id);
}
