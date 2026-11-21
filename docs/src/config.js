// Налаштування сайту. Тут можна змінити контакти й параметри підключення.
export const CONFIG = {
  // Контакти на головній сторінці (заміни на свої)
  contacts: {
    telegram: '@your_telegram',
    phone: '+380 XX XXX XX XX',
    email: 'hello@example.com'
  },
  // Підключення до вузла (має збігатися з прошивкою ESP32)
  houseId: '9yub7aayg3lv',
  brokerUrl: 'wss://broker.hivemq.com:8884/mqtt',
  // Через скільки хвилин бездіяльності панель блокується
  autoLockMinutes: 15
};
