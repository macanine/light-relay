import { useNavigate } from 'react-router-dom';

export type OpenPriceEditor = (model: string) => void;

/** Opens the pricing page on one model's price, from anywhere a model's spend is read. */
export function useOpenPriceEditor(): OpenPriceEditor | null {
  const navigate = useNavigate();
  return (model) => navigate(`/pricing?model=${encodeURIComponent(model)}`);
}
